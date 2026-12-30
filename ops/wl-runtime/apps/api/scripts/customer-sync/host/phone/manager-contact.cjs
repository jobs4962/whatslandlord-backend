'use strict';

// Server-only property adapter for jobs4962/whatslandlord-backend c5e2f26.
// Mount behind authMiddleware. No token forwarding, phone origination or SMS.
const manager = 'Property Manager';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
class ContactError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
function check(ok, status = 403, code = 'CONTACT_UNAVAILABLE') {
  if (!ok) throw new ContactError(status, code);
}
const lower = value => String(value ?? '').trim().toLowerCase();
function e164(value) {
  check(typeof value === 'string' && value.length <= 40 && /^\+?[0-9 ().-]+$/.test(value));
  let phone = value.replace(/[ ().-]/g, '');
  if (/^[2-9]\d{2}[2-9]\d{6}$/.test(phone)) phone = '+1' + phone;
  if (/^1[2-9]\d{2}[2-9]\d{6}$/.test(phone)) phone = '+' + phone;
  check(/^\+[1-9]\d{7,14}$/.test(phone) && (!phone.startsWith('+1') || /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(phone)));
  return phone; // Carrier/geographic authorization belongs to the communications service.
}
function selector(body) {
  check(body && typeof body === 'object' && !Array.isArray(body) &&
    Object.keys(body).length === 2 && Object.hasOwn(body, 'contactType') &&
    Object.hasOwn(body, 'contactId') && ['tenant','vendor'].includes(body.contactType) &&
    typeof body.contactId === 'string' && uuid.test(body.contactId), 400, 'INVALID_CONTACT');
  return { contactType: body.contactType, contactId: body.contactId };
}
async function sessionActive(deps, session) {
  check(typeof deps.isSessionActive === 'function', 503, 'SESSION_AUTHORITY_UNAVAILABLE');
  check(await deps.isSessionActive(session) === true, 401, 'SESSION_INACTIVE');
}
async function scope(db, session, kind, subscription) {
  const { companyId, userId, roleId } = session;
  const user = await db.user.findFirst({
    where: { id: userId, companyId, status: 'Active', roleId },
    select: { id: true, companyId: true, email: true, status: true, roleId: true,
      company: { select: { id: true, status: true, email: true, planName: true, planType: true,
        trialEndsAt: true, planEndsAt: true, graceEndsAt: true } },
      role: { select: { name: true, permissions: { select: { module: true, canView: true, canCreate: true } } } },
      assignments: { select: { propertyId: true, buildingId: true, unitId: true } } }
  });
  check(user && user.id === userId && user.companyId === companyId && user.status === 'Active' &&
    user.roleId === roleId && user.role?.name === manager && user.company?.id === companyId &&
    user.company.status === 'Active' && lower(user.email) && lower(user.email) === lower(session.email));
  check(subscription(user.company)?.isAccessBlocked === false);
  const membership = await db.companyUser.findUnique({
    where: { email: user.email }, select: { companyId: true, role: true, status: true }
  });
  const owner = lower(user.email) === lower(user.company.email);
  if (membership) check(membership.companyId === companyId && membership.status === 'Active' &&
    (membership.role === manager || (owner && membership.role === 'Admin')));
  check(owner || membership?.role === manager);
  // Primary managers have full rights in the property service. Honor explicit denials.
  const perms = user.role.permissions;
  if (perms.length) {
    const comm = perms.find(p => p.module === 'Communication');
    const resource = perms.find(p => p.module === (kind === 'tenant' ? 'Tenants' : 'Maintenance'));
    check(comm?.canView === true && comm.canCreate === true && resource?.canView === true);
  }
  const grants = user.assignments;
  check(grants.length > 0 || owner);
  return (propertyId, unit = null) => grants.length === 0 || grants.some(g =>
    (g.propertyId || g.buildingId || g.unitId) && (!g.propertyId || g.propertyId === propertyId) &&
    (!g.buildingId || g.buildingId === unit?.buildingId) && (!g.unitId || g.unitId === unit?.id));
}
async function restored(db, companyId, ids) {
  // Unlike the UI list helper, a failed restore-bin read must abort the lookup.
  const rows = await db.restoreBin.findMany({
    where: { OR: [{ companyId }, { companyId: null }], entityId: { in: ids } },
    select: { entityId: true }
  });
  return new Set(rows.map(r => lower(r.entityId)));
}
async function tenantPhone(db, companyId, id, allows) {
  const row = await db.tenant.findFirst({
    where: { id, companyId, status: 'Active' },
    select: { id: true, companyId: true, status: true, phone: true, unitId: true, unit: { select: {
      id: true, buildingId: true, propertyId: true, unitNumber: true,
      building: { select: { propertyId: true } },
      property: { select: { companyId: true, status: true } }
    } } }
  });
  const u = row?.unit;
  check(row && row.id === id && row.companyId === companyId && row.status === 'Active' &&
    u && u.id === row.unitId && u.propertyId && u.building?.propertyId === u.propertyId &&
    u.property?.companyId === companyId && u.property.status === 'Active' && allows(u.propertyId, u));
  const twins = await db.unit.findMany({ where: { propertyId: u.propertyId },
    select: { id: true, unitNumber: true } });
  const key = number => lower(number).replace(/^unit\s+/, '');
  const same = twins.filter(v => key(v.unitNumber) === key(u.unitNumber));
  const removed = await restored(db, companyId, [id, u.id, u.propertyId, u.buildingId, ...same.map(v => v.id)]);
  check(removed.size === 0);
  return row.phone;
}
async function vendorPhone(db, companyId, id, allows) {
  const row = await db.vendor.findFirst({
    where: { id, companyId },
    select: { id: true, companyId: true, phone: true, email: true }
  });
  check(row && row.id === id && row.companyId === companyId);
  const linked = await db.user.findFirst({ where: { email: row.email, companyId }, select: { status: true } });
  check(!linked || linked.status === 'Active');
  const jobs = allows(null) ? [] : await db.workOrder.findMany({
    where: { companyId, vendorId: id, status: { in: ['Open','Assigned','InProgress'] },
      property: { companyId, status: 'Active' } },
    select: { id: true, propertyId: true }
  });
  const allowed = jobs.filter(job => allows(job.propertyId));
  const removed = await restored(db, companyId, [id, ...allowed.flatMap(job => [job.id, job.propertyId])]);
  check(!removed.has(lower(id)) && (allows(null) || allowed.some(job =>
    !removed.has(lower(job.id)) && !removed.has(lower(job.propertyId)))));
  return row.phone;
}
async function resolveManagerContact(deps, session, body) {
  const { contactType, contactId } = selector(body);
  check(session && session.roleName === manager && session.isPrimary !== false &&
    [session.userId, session.companyId, session.roleId].every(id => typeof id === 'string' && id.trim()),
    403, 'MANAGER_REQUIRED');
  const { userId, companyId } = session;
  await sessionActive(deps, session);
  const destinationE164 = await deps.prisma.$transaction(async db => {
    const allows = await scope(db, session, contactType, deps.computeCompanySubscriptionState);
    const lookup = contactType === 'tenant' ? tenantPhone : vendorPhone;
    return e164(await lookup(db, companyId, contactId, allows));
  }, { isolationLevel: 'RepeatableRead' });
  await sessionActive(deps, session);
  return Object.freeze({ companyId, userId, contactType, contactId, destinationE164 });
}

// prepare must bind an eligible business line and a single-use preview, never dial.
// It owns the reply shape. No request body, auth header or raw JWT is passed through.
function managerContactHandler(deps, prepare) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      check(!Object.keys(req.query || {}).length, 400, 'INVALID_CONTACT');
      const resolved = await resolveManagerContact(deps, req.user, req.body);
      const preview = await prepare(resolved, req.user);
      await sessionActive(deps, req.user);
      return res.status(200).json(preview);
    } catch (err) {
      if (err instanceof ContactError) return res.status(err.status).json({ code: err.code });
      return res.status(503).json({ code: 'CONTACT_AUTHORITY_UNAVAILABLE' });
    }
  };
}
module.exports = { resolveManagerContact, managerContactHandler };
