'use strict';
// Server-only, loaded by the existing communications router. No Twilio client or worker.
const {createHash, createPrivateKey, randomUUID, sign} = require('node:crypto');
const origin = 'https://property.whatslandlord.com';
const prefix = '/integrations/whatslandlord/sms/';
const fields = {
  Eligibility: ['channel'], Threads: ['limit'], Messages: ['conversationId','limit'],
  Send: ['clientRequestId','body'], Operation: ['clientRequestId'], Read: ['messageId']
};
const uuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const exact = (obj, keys) => obj !== null && typeof obj === 'object' &&
  Object.getPrototypeOf(obj) === Object.prototype && Object.keys(obj).length === keys.length &&
  keys.every(k => Object.hasOwn(obj,k));
const flag = v => v === true || v === 1 || v === 1n;
const validText = v => typeof v === 'string' && v.length <= 1600 && !!v.trim() &&
  !v.includes('\0') && v.isWellFormed();
const sorted = v => v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
const valid = (action, envelope) => {
  if (!exact(envelope, ['tenantId','input']) || !uuid(envelope.tenantId)) return false;
  const q = envelope.input;
  const keys = action === 'Messages' && q && Object.hasOwn(q,'cursor')
    ? [...fields.Messages, 'cursor'] : fields[action];
  return exact(q, keys) && keys.every(k => k === 'channel' ? q[k] === 'SMS' :
    k === 'limit' ? q[k] === 25 : k === 'body' ? validText(q[k]) : uuid(q[k]));
};
function phone(value) {
  if (typeof value !== 'string' || !/^\+?[\d .()-]+$/.test(value)) return null;
  const n = value.replace(/[ .()-]/g,'');
  if (/^\d{10}$/.test(n)) return '+1' + n;
  if (/^1\d{10}$/.test(n)) return '+' + n;
  return /^\+[1-9]\d{7,14}$/.test(n) ? n : null;
}

// Prove that the installed property guard denies both cross-company and peer access.
// This path never reads, writes or implicitly creates a property chat.
async function isolation(guard) {
  const manager = {roleName:'MANAGER',companyId:'a'};
  const tenant = {roleName:'TENANT',companyId:'a'};
  if (await guard(manager, tenant) !== true) return false;
  for (const pair of [[manager,{...tenant,companyId:'b'}],[tenant,tenant],[manager,manager]]) {
    try { await guard(...pair); return false; }
    catch (e) { if (e?.statusCode !== 403 || e.code !== 'FORBIDDEN') return false; }
  }
  return true;
}

// Match the property active-resident lookup. A profile preference never proves the
// tenant owns the number or consented to a conversation. Only a trusted backend
// resolver can supply both receipts. Keep all reads in the caller's transaction.
async function currentLease(tx, actor, tenantId, residentId) {
  const {companyId,sessionId,userId,roleId} = actor;
  const now = new Date();
  const leases = await tx.$queryRaw`
    SELECT l.id AS leaseId, l.endDate, t.id AS tenantId, t.companyId, p.id AS propertyId,
           un.id AS unitId, un.unitNumber, s.expires
    FROM users u JOIN tenants t ON t.companyId=u.companyId AND t.email=u.email AND t.status='Active'
    JOIN leases l ON l.tenantId=t.id AND l.companyId=u.companyId AND l.status='Active'
      AND l.startDate<=${now} AND l.endDate>${now}
    JOIN units un ON un.id=l.unitId AND un.id=t.unitId AND un.propertyId=l.propertyId
      AND un.status IN ('Occupied','UnderMaintenance')
    JOIN properties p ON p.id=l.propertyId AND p.companyId=u.companyId AND p.status='Active'
    JOIN wl_property_sessions s ON s.companyId=u.companyId AND s.sessionId=${sessionId}
      AND s.userId=${userId} AND s.roleId=${roleId} AND s.state='ACTIVE' AND s.expires>${+now}
    WHERE u.companyId=${companyId} AND u.id=${residentId} AND u.status='Active' LIMIT 2`;
  const l = leases[0];
  if (leases.length !== 1 || l.tenantId !== tenantId || l.companyId !== companyId ||
      ![l.leaseId,l.unitId,l.propertyId].every(uuid) || !(l.endDate instanceof Date) ||
      !Number.isSafeInteger(+l.endDate) || !Number.isSafeInteger(Number(l.expires))) return null;
  const expires = Math.min(actor.exp*1000, Number(l.expires), +l.endDate);
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) return null;
  const deleted = await tx.$queryRaw`
    SELECT rb.entityId AS removed, oldunit.unitNumber AS oldNumber FROM restore_bin rb
    LEFT JOIN units oldunit ON oldunit.id=rb.entityId AND oldunit.propertyId=${l.propertyId}
    WHERE (rb.companyId=${companyId} OR rb.companyId IS NULL)
      AND (rb.entityId IN (${l.leaseId},${l.unitId},${l.propertyId}) OR oldunit.id IS NOT NULL)`;
  const unit = v => String(v ?? '').trim().replace(/^unit\s+/i,'').trim().toLowerCase();
  if (!unit(l.unitNumber) || deleted.some(row => [l.leaseId,l.unitId,l.propertyId].includes(row.removed) ||
    unit(row.oldNumber) === unit(l.unitNumber))) return null;
  // expires bounds this request. Only the resident support consent may use
  // leaseEndMs to bound the lifetime of a verified phone independently.
  return {leaseId:l.leaseId,expires,leaseEndMs:+l.endDate};
}

async function directProof(tx,actor,tenantId,residentId,number,resolveDirectEvidence) {
  const l = await currentLease(tx,actor,tenantId,residentId);
  if (!l) return null;
  const scope = Object.freeze({companyId:actor.companyId,tenantId,residentId,leaseId:l.leaseId,phone:number,
    channel:'SMS',purpose:'TENANT_CONVERSATION'});
  const receipt = await resolveDirectEvidence(tx,scope,Object.freeze({
    managerId:actor.userId,sessionHash:createHash('sha256').update(actor.sessionId).digest('hex'),expires:l.expires}));
  if (receipt === null) return null;
  if (!exact(receipt,[...Object.keys(scope),'assignmentId','verifiedPhoneId','consentReceiptId','validUntil',
      'verified','consented','suppressed']) || Object.keys(scope).some(k => receipt[k] !== scope[k]) ||
      !uuid(receipt.assignmentId) || !uuid(receipt.verifiedPhoneId) || !uuid(receipt.consentReceiptId) ||
      !Number.isSafeInteger(receipt.validUntil)) throw Error('Invalid SMS evidence');
  const validUntil = Math.min(l.expires,receipt.validUntil);
  if (validUntil <= Date.now() || receipt.verified !== true || receipt.consented !== true ||
      receipt.suppressed !== false) return null;
  return {residentId,leaseId:l.leaseId,assignmentId:receipt.assignmentId,verifiedPhoneId:receipt.verifiedPhoneId,
    consentReceiptId:receipt.consentReceiptId,validUntil};
}

// Parameterized MySQL 8 reads. A tenant can have an account notice without an active lease.
// The carrier service independently requires exact company, manager, tenant, phone and audited linkage.
async function resolve(prisma, guard, actor, tid, resolveDirectEvidence) {
  const cid = actor.companyId;
  return prisma.$transaction(async tx => {
    const rows = await tx.$queryRaw`
      SELECT t.id, t.companyId, t.phone, t.smsOptIn, u.id AS residentId
      FROM tenants t JOIN users u ON u.companyId=t.companyId AND u.email=t.email AND u.status='Active'
      JOIN roles r ON r.id=u.roleId AND r.name='Tenant'
      JOIN companies c ON c.id=t.companyId AND c.status='Active'
      WHERE t.companyId=${cid} AND t.id=${tid} AND t.status='Active'
        AND NOT EXISTS (SELECT 1 FROM restore_bin b WHERE b.entityId IN (t.id,u.id)
          AND (b.companyId=t.companyId OR b.companyId IS NULL)) LIMIT 2`;
    const t = rows[0];
    const number = phone(t?.phone);
    if (rows.length !== 1 || t.id !== tid || t.companyId !== cid || !uuid(t.residentId) ||
        actor.userId === t.residentId || !number) return null;
    if (await guard({roleName:'MANAGER',companyId:cid},{roleName:'TENANT',companyId:t.companyId}) !== true)
      return null;
    const digits = number.slice(1);
    const local = /^1\d{10}$/.test(digits) ? digits.slice(1) : digits;
    const owners = await tx.$queryRaw`
      SELECT id FROM tenants WHERE companyId=${cid} AND status='Active'
      AND REGEXP_REPLACE(phone,'[^0-9]','') IN (${digits},${local}) LIMIT 2`;
    if (owners.length !== 1 || owners[0].id !== tid) return null;
    // Do not infer marketing or conversational consent from this preference.
    const logs = await tx.$queryRaw`
      SELECT companyId,action,phoneNumber,createdAt,consentSource FROM sms_consent_logs
      WHERE tenantId=${tid} ORDER BY createdAt DESC LIMIT 2`;
    const last = logs[0];
    const opted = flag(t.smsOptIn) && last?.companyId === cid && last.action === 'OPT_IN' &&
      last.consentSource === 'app_tenant_profile' && phone(last.phoneNumber) === number &&
      Number.isFinite(+last.createdAt) && +last.createdAt <= Date.now() &&
      (logs.length === 1 || +last.createdAt > +logs[1].createdAt);
    const direct = resolveDirectEvidence
      ? await directProof(tx,actor,tid,t.residentId,number,resolveDirectEvidence) : null;
    return {phone:number, smsOptIn:!!opted, residentId:t.residentId,direct};
  }, {isolationLevel:'RepeatableRead',maxWait:2000,timeout:4000});
}

const knownErrors = {
  400:['INVALID_SMS_REQUEST'], 403:['SMS_FORBIDDEN'],
  409:['NOTICES_ONLY','SMS_OPT_IN_REQUIRED','SMS_SUPPRESSED','NONCE_REPLAY',
       'REGISTRATION_REQUIRED','SENDER_AUTHORIZATION_REQUIRED','DIRECT_CONSENT_REQUIRED',
       'REQUEST_CONFLICT','OPERATION_PENDING'],
  503:['SMS_UNAVAILABLE']
};
const label = v => typeof v === 'string' && /^[A-Z][A-Z0-9_]{0,62}$/.test(v);
const date = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
function allowedResponse(action, status, r, q) {
  if (status >= 400) return knownErrors[status]?.includes(r?.code) && exact(r,['code']);
  if (status === 202) return ['Send','Operation'].includes(action) &&
    exact(r,['clientRequestId','status','channel','needsReconciliation']) &&
    r.status === 'PENDING' && r.needsReconciliation === true &&
    r.clientRequestId === q.clientRequestId && r.channel === 'SMS';
  if (status !== 200) return false;
  if (action === 'Eligibility') {
    const keys = r?.allowed === true ? ['allowed','channel'] : ['allowed','reason'];
    if (r?.businessNumber !== undefined) {
      if (!r.businessNumber || phone(r.businessNumber) !== r.businessNumber) return false;
      keys.push('businessNumber');
    }
    return exact(r,keys) && (r.allowed === false && label(r.reason) ||
      r.allowed === true && r.channel === 'SMS');
  }
  if (action === 'Read') return exact(r,['id','read']) && r.id === q.messageId && r.read === true;
  if (action === 'Threads') return exact(r,['items']) && Array.isArray(r.items) && r.items.length <= 25 &&
    r.items.every(m => exact(m,['id','channel','lastMessageAt','unread']) && uuid(m.id) &&
      m.channel === 'SMS' && date(m.lastMessageAt) && Number.isSafeInteger(m.unread) && m.unread >= 0);
  if (action === 'Messages') return exact(r,['items','nextCursor']) &&
    (r.nextCursor === null || uuid(r.nextCursor)) && Array.isArray(r.items) && r.items.length <= 25 &&
    r.items.every(m => exact(m,['id','conversationId','direction','body','createdAt','status']) &&
      uuid(m.id) && m.conversationId === q.conversationId && ['INBOUND','OUTBOUND'].includes(m.direction) &&
      validText(m.body) && date(m.createdAt) && label(m.status));
  return exact(r,['id','conversationId','clientRequestId','channel','direction','status','needsReconciliation']) &&
    uuid(r.id) && uuid(r.conversationId) && r.clientRequestId === q.clientRequestId && r.channel === 'SMS' &&
    r.direction === 'OUTBOUND' && label(r.status) && typeof r.needsReconciliation === 'boolean';
}

async function readResponse(response) {
  if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) throw Error('Unavailable');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 262144) throw Error('Unavailable');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function signingKey() {
  const pem = Buffer.from(process.env.WL_PROPERTY_SIGNING_KEY_B64 || '', 'base64');
  let key;
  try {
    if (!pem.toString('ascii',0,27).startsWith('-----BEGIN PRIVATE KEY-----')) throw Error('Missing server key');
    key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw Error('Wrong server key');
  } finally { pem.fill(0); }
  return key;
}

function createAssignedSmsHost({prisma, isPropertySessionActive, assertChatAllowed, resolveDirectEvidence,
    request=globalThis.fetch}) {
  if (resolveDirectEvidence !== undefined && typeof resolveDirectEvidence !== 'function')
    throw Error('Invalid SMS evidence resolver');
  const key = signingKey();
  const checkSession = async a => a?.roleName === 'Property Manager' && a.isPrimary === true &&
    [a.companyId,a.userId,a.sessionId].every(uuid) && Number.isSafeInteger(a.exp) && a.exp*1000 > Date.now() &&
    await isPropertySessionActive(a) === true;
  const host = {checkSession, chatIsolationReady: () => isolation(assertChatAllowed)};
  for (const action of Object.keys(fields)) {
    host['smsTenant'+action] = async ({user:a,body:envelope},res) => {
      const error = (status,code) => res.status(status).json({code});
      const denied = () => error(403,'SMS_FORBIDDEN');
      const unavailable = () => error(503,'SMS_UNAVAILABLE');
      if (!valid(action,envelope)) return error(400,'INVALID_SMS_REQUEST');
      const {tenantId,input} = envelope;
      const path = prefix+action.toLowerCase();
      try {
        if (!await checkSession(a)) return denied();
        // Viewing a previously authorized notice/reply and reconciling an operation
        // do not require a current lease or a working care preference service.
        const evidence = ['Send','Eligibility'].includes(action) && process.env.WL_TWO_WAY_SMS_RELEASE==='approved'
          ? resolveDirectEvidence : undefined;
        const t = await resolve(prisma,assertChatAllowed,a,tenantId,evidence);
        if (!t || !await checkSession(a)) return denied();
        if (['Send','Eligibility'].includes(action) && process.env.WL_TWO_WAY_SMS_RELEASE !== 'approved') {
          return action === 'Send' ? error(409,'NOTICES_ONLY') :
            res.status(200).json({allowed:false,reason:'NOTICES_ONLY'});
        }
        const data = {companyId:a.companyId,appUserId:a.userId,tenantId,phone:t.phone,smsOptIn:t.smsOptIn,
          sessionHash:createHash('sha256').update(a.sessionId).digest('hex'),
          issuedAt:Date.now(), nonce:randomUUID(), input};
        if (t.direct) {
          if (t.direct.validUntil <= data.issuedAt) return denied();
          data.direct = {...t.direct,validUntil:Math.min(t.direct.validUntil,data.issuedAt+90000)};
        } else if (action === 'Send') return error(409,'DIRECT_CONSENT_REQUIRED');
        const body = JSON.stringify(sorted(data));
        const signature = sign(null,Buffer.from('WL-SMS-1\nproperty-01\nPOST\n'+path+'\n'+body),key).toString('base64url');
        const response = await request(origin+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
          headers:{'content-type':'application/json','authorization':'Bearer wl_sms_v1.property-01.'+signature},
          body});
        const result = await readResponse(response);
        if (!allowedResponse(action,response.status,result,input)) return unavailable();
        if (!await checkSession(a)) return denied();
        const fresh = await resolve(prisma,assertChatAllowed,a,tenantId,evidence);
        if (!fresh || fresh.phone !== t.phone || fresh.residentId !== t.residentId ||
            !await checkSession(a)) return denied();
        if (!!fresh.direct !== !!data.direct || data.direct && (data.direct.validUntil <= Date.now() ||
            fresh.direct.validUntil < data.direct.validUntil ||
            ['leaseId','assignmentId','verifiedPhoneId','consentReceiptId'].some(k => fresh.direct[k] !== data.direct[k]))) return denied();
        if (!data.direct && action === 'Eligibility' && result.allowed === true)
          return unavailable();
        return res.status(response.status).json(result);
      } catch {
        // A dropped response may still have reached the sender. Never resubmit a send here.
        return unavailable();
      }
    };
  }
  return Object.freeze(host);
}
module.exports = {createAssignedSmsHost,phone,currentLease,signingKey};
