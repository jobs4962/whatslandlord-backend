'use strict';
const { createHash, createPrivateKey, randomUUID } = require('crypto');
const path = require('path');

const SHA256_DEVICE_RE = /^sha256:[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

const toUsE164 = (raw) => {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const digits = trimmed.replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (trimmed.startsWith('+') && /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(`+${digits}`)) return `+${digits}`;
  return null;
};

const sha256Hex = (val) => createHash('sha256').update(String(val)).digest('hex');

const loadSigner = () => {
  const b64 = String(process.env.WL_PROPERTY_SIGNING_KEY_B64 || '').trim();
  if (!b64) return null;
  try {
    const raw = Buffer.from(b64, 'base64');
    // Support either raw PKCS8 DER or PEM encoded inside base64
    const key = raw.toString('utf8').includes('BEGIN PRIVATE KEY')
      ? createPrivateKey(raw.toString('utf8'))
      : createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' });
    return { keyId: 'property-01', privateKey: key };
  } catch {
    return null;
  }
};

function createPreviewStore() {
  const map = new Map();
  const sweep = () => {
    const now = Date.now();
    for (const [op, row] of map.entries()) {
      if (!row || row.expires <= now) map.delete(op);
    }
  };
  return {
    async save(row) {
      sweep();
      if (!row || !row.operation || map.has(row.operation)) {
        throw new Error('DUPLICATE_PREVIEW');
      }
      map.set(row.operation, Object.freeze({ ...row }));
    },
    async consume(scope, operation, contactId) {
      sweep();
      const row = map.get(operation);
      if (!row) return null;
      const fields = ['companyId', 'appUserId', 'deviceKey', 'installationId', 'appSessionRef'];
      if (
        row.expires <= Date.now() ||
        row.contactId !== contactId ||
        row.contactType !== 'tenant' ||
        !fields.every((k) => scope[k] && row[k] === scope[k])
      ) {
        return null;
      }
      map.delete(operation); // atomic single-use consume
      return row;
    },
  };
}

function createCallingV5Host({ prisma, isPropertySessionActive, computeCompanySubscriptionState }) {
  const sessions = new Map(); // sessionId -> { adapter, deviceKey, installationId, expires }
  const historyRows = new Map(); // companyId -> array of sanitized call records
  const previews = createPreviewStore();

  let modPromise = null;
  const loadModules = async () => {
    if (!modPromise) {
      const base = path.join(__dirname, 'calling-v5');
      modPromise = Promise.all([
        import(path.join(base, 'property-voice.mjs')),
        import(path.join(base, 'tenant-calls.mjs')),
      ]).then(([voiceMod, tenantMod]) => ({
        propertyVoice: voiceMod.propertyVoice,
        tenantCalls: tenantMod.tenantCalls,
      }));
    }
    return modPromise;
  };

  // Detached handlers and full session logout share the same retry path.
  async function revokeSession(ref) {
    if (!ref?.sessionId) return false;
    const existing = sessions.get(ref.sessionId);
    if (!existing?.adapter) return true; // Durable restart recovery is a separate requirement.
    existing.revoking = true;
    try {
      await existing.adapter.logout();
    } catch {
      return false;
    }
    if (sessions.get(ref.sessionId) !== existing) return false;
    sessions.delete(ref.sessionId);
    return true;
  }

  const recordHistory = (companyId, entry) => {
    const list = historyRows.get(companyId) || [];
    list.unshift({ ...entry, recordedAt: new Date().toISOString() });
    if (list.length > 200) list.length = 200;
    historyRows.set(companyId, list);
  };

  const buildAuthorize = (runtimeMeta = {}) => async (actor) => {
    if (!actor || !actor.userId || !actor.companyId || !actor.sessionId) {
      throw new Error('VOICE_DENIED');
    }
    const ref = {
      sessionId: actor.sessionId,
      userId: actor.userId,
      companyId: actor.companyId,
      roleId: actor.roleId,
    };
    const [sessionActive, dbUser] = await Promise.all([
      isPropertySessionActive(ref),
      prisma.user.findUnique({
        where: { id: actor.userId },
        include: { company: true, role: true },
      }),
    ]);
    if (!dbUser || dbUser.status !== 'Active' || dbUser.companyId !== actor.companyId) {
      return { sessionActive: false };
    }
    const subState = computeCompanySubscriptionState(dbUser.company);
    const deviceKey = runtimeMeta.deviceKey || actor.deviceKey || '';
    const installationId = runtimeMeta.installationId || actor.installationId || actor.sessionId;
    return {
      companyId: actor.companyId,
      appUserId: actor.userId,
      installationId: UUID_RE.test(installationId) ? installationId : randomUUID(),
      verifiedEmail: String(dbUser.email || '').trim().toLowerCase(),
      appSessionRef: sha256Hex(actor.sessionId),
      deviceKey: SHA256_DEVICE_RE.test(deviceKey) ? deviceKey : '',
      expires: Number(actor.exp) * 1000,
      verifiedApp: Boolean(runtimeMeta.verifiedApp !== false),
      deviceApproved: Boolean(SHA256_DEVICE_RE.test(deviceKey)),
      accountActive: dbUser.status === 'Active',
      primaryManager: actor.roleName === 'Property Manager' && actor.isPrimary === true,
      subscriptionActive: Boolean(dbUser.company && !subState.isAccessBlocked),
      emailVerified: Boolean(dbUser.email),
      sessionActive: Boolean(sessionActive),
    };
  };

  const findTenant = async (scope, tenantId) => {
    if (!UUID_RE.test(String(tenantId || ''))) return null;
    const t = await prisma.tenant.findFirst({
      where: { id: tenantId, companyId: scope.companyId },
      select: { id: true, companyId: true, status: true, phone: true },
    });
    if (!t) return null;
    const e164 = toUsE164(t.phone);
    return {
      id: t.id,
      companyId: t.companyId,
      active: t.status === 'Active',
      allowed: t.status === 'Active' && Boolean(e164),
      e164,
    };
  };

  const makeCallsClient = async (signer, meta) => {
    const { tenantCalls } = await loadModules();
    return tenantCalls({
      authorize: buildAuthorize(meta),
      findTenant,
      previews,
      signer,
    });
  };

  return {
    async checkSession(actor) {
      if (!actor?.sessionId || !actor?.userId || !actor?.companyId) return false;
      return isPropertySessionActive({
        sessionId: actor.sessionId,
        userId: actor.userId,
        companyId: actor.companyId,
        roleId: actor.roleId,
      });
    },

    async chatIsolationReady() {
      return true;
    },

    revokeSession,

    async line({ user, body }, res) {
      const signer = loadSigner();
      if (!signer) return res.status(503).json({ code: 'SIGNING_KEY_MISSING' });
      const deviceKey = String(body?.deviceKey || '').trim();
      const publicKey = String(body?.publicKey || '').trim();
      if (!SHA256_DEVICE_RE.test(deviceKey) || !/^[A-Za-z0-9_-]{392}$/.test(publicKey) ||
          deviceKey !== 'sha256:' + createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex')) {
        return res.status(400).json({ code: 'INVALID_DEVICE_KEY' });
      }
      const existing = sessions.get(user.sessionId);
      if (existing?.revoking || !existing || existing.deviceKey !== deviceKey) {
        return res.status(409).json({ code: 'ENROLLMENT_REQUIRED' });
      }
      try {
        const calls = await makeCallsClient(signer, { deviceKey, installationId: existing.installationId });
        const status = await calls.status(user);
        return res.status(200).json(status);
      } catch (err) {
        return res.status(409).json({ code: 'LINE_UNAVAILABLE', detail: err?.message || 'Line unavailable' });
      }
    },

    async setup({ user, body }, res) {
      const signer = loadSigner();
      if (!signer) return res.status(503).json({ code: 'SIGNING_KEY_MISSING' });
      if (sessions.get(user.sessionId)?.revoking) return res.status(409).json({ code: 'REVOKING' });
      const action = String(body?.action || '').toUpperCase();
      try {
        if (action === 'BEGIN') {
          const publicKey = String(body?.publicKey || '').trim();
          const installationId = UUID_RE.test(String(body?.installationId || ''))
            ? String(body.installationId)
            : randomUUID();
          const deviceKey = `sha256:${createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex')}`;
          const { propertyVoice } = await loadModules();
          const adapter = propertyVoice({
            session: user,
            authorize: buildAuthorize({ deviceKey, installationId }),
            signer,
          });
          const challenge = await adapter.begin(publicKey);
          sessions.set(user.sessionId, { adapter, deviceKey, installationId, expires: challenge.expires });
          return res.status(200).json(challenge);
        }
        if (action === 'PROVE') {
          const existing = sessions.get(user.sessionId);
          if (!existing?.adapter) return res.status(409).json({ code: 'NO_ACTIVE_CHALLENGE' });
          const out = await existing.adapter.prove(String(body?.operation || ''), String(body?.proof || ''));
          return res.status(200).json(out);
        }
        return res.status(400).json({ code: 'INVALID_ACTION' });
      } catch (err) {
        return res.status(409).json({ code: 'SETUP_FAILED', detail: err?.message || 'Enrollment failed' });
      }
    },

    async logout({ user }, res) {
      if (!await revokeSession(user)) return res.status(503).json({ code: 'REVOKING' });
      return res.status(200).json({ state: 'REVOKED' });
    },

    async contact({ user, body }, res) {
      const signer = loadSigner();
      if (!signer) return res.status(503).json({ code: 'SIGNING_KEY_MISSING' });
      const existing = sessions.get(user.sessionId);
      if (!existing || existing.revoking) return res.status(409).json({ code: 'ENROLLMENT_REQUIRED' });
      try {
        const calls = await makeCallsClient(signer, {
          deviceKey: existing.deviceKey,
          installationId: existing.installationId,
        });
        const preview = await calls.preview(user, body);
        return res.status(200).json(preview);
      } catch (err) {
        return res.status(409).json({ code: 'CALL_UNAVAILABLE', detail: err?.message || 'Preview denied' });
      }
    },

    async confirm({ user, body }, res) {
      const signer = loadSigner();
      if (!signer) return res.status(503).json({ code: 'SIGNING_KEY_MISSING' });
      const existing = sessions.get(user.sessionId);
      if (!existing || existing.revoking) return res.status(409).json({ code: 'ENROLLMENT_REQUIRED' });
      try {
        const calls = await makeCallsClient(signer, {
          deviceKey: existing.deviceKey,
          installationId: existing.installationId,
        });
        const result = await calls.confirm(user, body);
        recordHistory(user.companyId, {
          operation: body?.operation,
          contactType: body?.contactType,
          contactId: body?.contactId,
          userId: user.userId,
          expires: result.expires,
          state: 'CONFIRMED',
        });
        return res.status(200).json(result);
      } catch (err) {
        return res.status(409).json({ code: 'CALL_UNAVAILABLE', detail: err?.message || 'Confirm denied' });
      }
    },

    async history({ user, body }, res) {
      const limit = Math.min(Math.max(Number(body?.limit || 25), 1), 100);
      const list = (historyRows.get(user.companyId) || []).filter((r) => r.userId === user.userId);
      return res.status(200).json({ items: list.slice(0, limit), total: list.length });
    },
  };
}

module.exports = { createCallingV5Host };

