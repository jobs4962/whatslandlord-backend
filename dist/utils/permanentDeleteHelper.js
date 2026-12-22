"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.purgeLeasePermanently = purgeLeasePermanently;
exports.purgeUnitPermanently = purgeUnitPermanently;
exports.purgePropertyPermanently = purgePropertyPermanently;
exports.purgeTenantPermanently = purgeTenantPermanently;
exports.purgeOwnerPermanently = purgeOwnerPermanently;
const buildUnitVariants = (unitNumber) => {
    const raw = String(unitNumber || '').trim();
    if (!raw)
        return [];
    const bare = raw.replace(/^unit\s+/i, '').trim();
    return Array.from(new Set([raw, bare, bare ? `Unit ${bare}` : ''].filter(Boolean)));
};
const clearUserAccountByEmail = async (tx, email) => {
    if (!email)
        return;
    const normEmail = email.trim().toLowerCase();
    if (!normEmail)
        return;
    const users = await tx.user.findMany({ where: { email: normEmail }, select: { id: true } }).catch(() => []);
    const userIds = users.map((u) => u.id);
    if (userIds.length > 0) {
        await tx.auditLog.updateMany({ where: { userId: { in: userIds } }, data: { userId: null } }).catch(() => { });
        await tx.user.deleteMany({ where: { email: normEmail } }).catch(() => { });
    }
};
/**
 * Permanently deletes a lease and its dependent payments/move records while leaving parent property/unit/tenant intact.
 */
async function purgeLeasePermanently(tx, leaseId) {
    await tx.rentPayment.deleteMany({ where: { leaseId } }).catch(() => { });
    await tx.moveIn.deleteMany({ where: { leaseId } }).catch(() => { });
    await tx.moveOut.deleteMany({ where: { leaseId } }).catch(() => { });
    await tx.lease.deleteMany({ where: { id: leaseId } }).catch(() => { });
}
/**
 * Permanently deletes a unit and all of its billing, leases, and maintenance records,
 * leaving parent property/owner intact and resetting affected unassigned tenants to $0 fresh state.
 */
async function purgeUnitPermanently(tx, unitId, snapshot) {
    const unitRec = await tx.unit
        .findUnique({
        where: { id: unitId },
        include: {
            leases: { select: { id: true, tenantId: true } },
            tenants: { select: { id: true } },
        },
    })
        .catch(() => null);
    const propId = unitRec?.propertyId || snapshot?.propertyId || null;
    const unitVariants = buildUnitVariants(unitRec?.unitNumber || snapshot?.unitNumber);
    const leaseIds = (unitRec?.leases || []).map((l) => l.id).filter(Boolean);
    const dbLeases = leaseIds.length === 0
        ? await tx.lease.findMany({ where: { unitId }, select: { id: true, tenantId: true } }).catch(() => [])
        : unitRec?.leases || [];
    const allLeaseIds = Array.from(new Set([...leaseIds, ...dbLeases.map((l) => l.id)]));
    const affectedTenantIds = Array.from(new Set([
        ...(unitRec?.tenants || []).map((t) => t.id),
        ...dbLeases.map((l) => l.tenantId),
        snapshot?.previousTenantId,
        snapshot?.tenantId,
    ].filter(Boolean)));
    if (propId && unitVariants.length > 0) {
        await tx.invoice.deleteMany({ where: { propertyId: propId, unitNumber: { in: unitVariants } } }).catch(() => { });
        await tx.serviceRequest.deleteMany({ where: { propertyId: propId, unitNumber: { in: unitVariants } } }).catch(() => { });
    }
    const payOr = [{ unitId }];
    if (allLeaseIds.length > 0)
        payOr.push({ leaseId: { in: allLeaseIds } });
    await tx.rentPayment.deleteMany({ where: { OR: payOr } }).catch(() => { });
    const moveOr = [{ unitId }];
    if (allLeaseIds.length > 0)
        moveOr.push({ leaseId: { in: allLeaseIds } });
    await tx.moveIn.deleteMany({ where: { OR: moveOr } }).catch(() => { });
    await tx.moveOut.deleteMany({ where: { OR: moveOr } }).catch(() => { });
    await tx.lease.deleteMany({ where: { unitId } }).catch(() => { });
    if (affectedTenantIds.length > 0) {
        await tx.tenant
            .updateMany({
            where: {
                id: { in: affectedTenantIds },
                OR: [{ unitId: null }, { unitId }],
            },
            data: { unitId: null, previousBalance: 0, openingBalance: 0 },
        })
            .catch(() => { });
    }
    if (unitRec) {
        await tx.unit.deleteMany({ where: { id: unitId } }).catch(() => { });
    }
}
/**
 * Permanently deletes a property and all child buildings, units, leases, invoices, payments,
 * work orders, service requests, and documents while keeping parent owner intact.
 */
async function purgePropertyPermanently(tx, propertyId) {
    const [units, leases] = await Promise.all([
        tx.unit.findMany({ where: { propertyId }, select: { id: true } }).catch(() => []),
        tx.lease.findMany({ where: { propertyId }, select: { id: true, tenantId: true } }).catch(() => []),
    ]);
    const unitIds = units.map((u) => u.id);
    const leaseIds = leases.map((l) => l.id);
    const leaseTenantIds = Array.from(new Set(leases.map((l) => l.tenantId).filter(Boolean)));
    await tx.invoice.deleteMany({ where: { propertyId } }).catch(() => { });
    const payOr = [{ propertyId }];
    if (unitIds.length > 0)
        payOr.push({ unitId: { in: unitIds } });
    if (leaseIds.length > 0)
        payOr.push({ leaseId: { in: leaseIds } });
    await tx.rentPayment.deleteMany({ where: { OR: payOr } }).catch(() => { });
    const moveOr = [];
    if (unitIds.length > 0)
        moveOr.push({ unitId: { in: unitIds } });
    if (leaseIds.length > 0)
        moveOr.push({ leaseId: { in: leaseIds } });
    if (moveOr.length > 0) {
        await tx.moveIn.deleteMany({ where: { OR: moveOr } }).catch(() => { });
        await tx.moveOut.deleteMany({ where: { OR: moveOr } }).catch(() => { });
    }
    await tx.lease.deleteMany({ where: { propertyId } }).catch(() => { });
    await tx.workOrder.deleteMany({ where: { propertyId } }).catch(() => { });
    await tx.serviceRequest.deleteMany({ where: { propertyId } }).catch(() => { });
    await tx.tenantDocument.deleteMany({ where: { propertyId } }).catch(() => { });
    await tx.ownerDocument.deleteMany({ where: { propertyId } }).catch(() => { });
    if (unitIds.length > 0) {
        await tx.tenant
            .updateMany({
            where: {
                OR: [
                    { unitId: { in: unitIds } },
                    ...(leaseTenantIds.length > 0 ? [{ id: { in: leaseTenantIds }, unitId: null }] : []),
                ],
            },
            data: { unitId: null, previousBalance: 0, openingBalance: 0 },
        })
            .catch(() => { });
        await tx.unit.deleteMany({ where: { propertyId } }).catch(() => { });
    }
    await tx.building.deleteMany({ where: { propertyId } }).catch(() => { });
    await tx.property.deleteMany({ where: { id: propertyId } }).catch(() => { });
}
/**
 * Permanently deletes a tenant and all dependent financial, lease, document, and login records,
 * freeing any still-linked parent unit cleanly back to Vacant.
 */
async function purgeTenantPermanently(tx, tenantId, snapshot) {
    const tenant = await tx.tenant
        .findUnique({ where: { id: tenantId }, select: { id: true, email: true, unitId: true } })
        .catch(() => null);
    const leases = await tx.lease.findMany({ where: { tenantId }, select: { id: true } }).catch(() => []);
    const leaseIds = leases.map((l) => l.id);
    const payOr = [{ tenantId }];
    if (leaseIds.length > 0)
        payOr.push({ leaseId: { in: leaseIds } });
    await tx.rentPayment.deleteMany({ where: { OR: payOr } }).catch(() => { });
    await tx.invoice.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.lease.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.charge.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.deposit.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.paymentPlan.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.screeningReport.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.insurancePolicy.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.tenantDocument.deleteMany({ where: { tenantId } }).catch(() => { });
    await tx.serviceRequest.deleteMany({ where: { tenantId } }).catch(() => { });
    await clearUserAccountByEmail(tx, tenant?.email || snapshot?.email);
    const unitIdToFree = tenant?.unitId || null;
    await tx.tenant.deleteMany({ where: { id: tenantId } }).catch(() => { });
    if (unitIdToFree) {
        const remainingOccupant = await tx.tenant
            .findFirst({ where: { unitId: unitIdToFree, status: { not: 'Inactive' } }, select: { id: true } })
            .catch(() => null);
        if (!remainingOccupant) {
            await tx.unit
                .updateMany({ where: { id: unitIdToFree, status: 'Occupied' }, data: { status: 'Vacant' } })
                .catch(() => { });
        }
    }
}
/**
 * Permanently deletes an owner, all owned properties & nested children, distributions, docs, and login user.
 */
async function purgeOwnerPermanently(tx, ownerId, snapshot) {
    const owner = await tx.owner
        .findUnique({ where: { id: ownerId }, select: { id: true, email: true } })
        .catch(() => null);
    await tx.ownerDistribution.deleteMany({ where: { ownerId } }).catch(() => { });
    await tx.ownerDocument.deleteMany({ where: { ownerId } }).catch(() => { });
    const snapshotPropIds = Array.isArray(snapshot?.properties)
        ? snapshot.properties.map((p) => (typeof p === 'string' ? p : p?.id)).filter(Boolean)
        : [];
    const ownedProps = await tx.property
        .findMany({
        where: {
            OR: [
                { ownerId },
                ...(snapshotPropIds.length > 0 ? [{ id: { in: snapshotPropIds } }] : []),
            ],
        },
        select: { id: true },
    })
        .catch(() => []);
    const allPropIds = Array.from(new Set([...ownedProps.map((p) => p.id), ...snapshotPropIds]));
    for (const propId of allPropIds) {
        await purgePropertyPermanently(tx, propId);
    }
    await clearUserAccountByEmail(tx, owner?.email || snapshot?.email);
    await tx.owner.deleteMany({ where: { id: ownerId } }).catch(() => { });
}
