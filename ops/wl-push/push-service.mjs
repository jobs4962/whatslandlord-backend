import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto'

const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)
const deny = () => { throw new Error('Push unavailable') }
const check = v => { if (!v) deny() }
const identity = v => {
  check(v && ['userId', 'companyId', 'sessionId'].every(k => uuid(v[k])))
  return { userId: v.userId, companyId: v.companyId, sessionId: v.sessionId }
}
const reference = v => {
  check(v && ['CHAT', 'SMS'].includes(v.kind) && uuid(v.companyId) && uuid(v.messageId) && uuid(v.conversationId))
  return { kind: v.kind, companyId: v.companyId, messageId: v.messageId, conversationId: v.conversationId }
}
const tokenValid = v => typeof v === 'string' && /^[\x21-\x7e]{20,4096}$/.test(v)
const sameIdentity = (a, b) => ['userId', 'companyId', 'sessionId'].every(k => a[k] === b[k])
const permanent = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'])

// Host callbacks must use current authoritative property data. Nothing here starts a worker.
export function createPushService({ store, authenticate, authorizeDevice, resolveRecipients, messaging, key, now = Date.now, enabled = false }) {
  check(Buffer.isBuffer(key) && key.length === 32)
  check([authenticate, authorizeDevice, resolveRecipients].every(v => typeof v === 'function'))
  const encryptionKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'wl-push-encryption-v1', 32))
  const digestKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'wl-push-digest-v1', 32))
  const digest = token => createHmac('sha256', digestKey).update(token).digest('hex')
  const aad = d => Buffer.from(JSON.stringify([d.companyId, d.userId, d.sessionId, d.installationId, d.tokenHash]))
  const seal = (token, binding) => {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
    cipher.setAAD(aad(binding))
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
  }
  const open = device => {
    const value = device.sealedToken
    const bytes = Buffer.from(value, 'base64')
    check(bytes.length > 28)
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey, bytes.subarray(0, 12))
    decipher.setAAD(aad(device))
    decipher.setAuthTag(bytes.subarray(12, 28))
    const token = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
    check(tokenValid(token) && digest(token) === device.tokenHash)
    return token
  }
  async function register(bearer, { token, installationId } = {}) {
    check(enabled === true && tokenValid(token) && uuid(installationId))
    const actor = identity(await authenticate(bearer))
    return store.transaction(async tx => {
      check(await authorizeDevice(tx, actor) === true)
      const binding = { ...actor, installationId, tokenHash: digest(token) }
      await store.register(tx, { id: randomUUID(), ...binding, sealedToken: seal(token, binding), at: now() })
      return { registered: true }
    })
  }
  // Call from the authenticated logout path before invalidating its server session.
  async function revoke(bearer, installationId) {
    check(uuid(installationId))
    const actor = identity(await authenticate(bearer))
    await store.transaction(tx => store.revoke(tx, actor, installationId, now()))
  }
  // Call inside the transaction that persists the message or its trusted inbox event.
  // resolveRecipients returns current authorized property user UUIDs, excluding the sender.
  async function enqueue(tx, input) {
    if (enabled !== true) return
    const ref = reference(input)
    const recipients = await resolveRecipients(tx, ref)
    check(Array.isArray(recipients) && recipients.every(uuid))
    for (const userId of new Set(recipients)) await store.enqueue(tx, ref, userId, now())
  }
  async function dispatchOne() {
    if (enabled !== true) return { status:'disabled' }
    check(typeof messaging?.send === 'function')
    const lease = randomUUID()
    const job = await store.transaction(tx => store.claim(tx, lease, now()))
    if (!job) return { status:'empty' }
    const finish = async (state, nextAt = 0, invalidate = false) => {
      try {
        await store.transaction(async tx => {
          await store.finish(tx, job.id, lease, state, nextAt)
          if (invalidate) await store.invalidate(tx, job.deviceId, job.userId, job.companyId, job.sessionId, now())
        })
        return { status:invalidate ? 'invalid_token' : state.toLowerCase() }
      } catch (e) {
        // Never repeat provider I/O while receipt persistence is uncertain.
        return { status:e?.code === 'PUSH_LEASE_LOST' ? 'lease_lost' : 'receipt_pending' }
      }
    }
    const retry = () => job.attempts >= 5 ? finish('FAILED') :
      finish('RETRY', now() + Math.min(900000, 60000 * 2 ** (job.attempts-1)))
    let token
    try {
      token = await store.transaction(async tx => {
        const d = await store.device(tx, job.deviceId)
        if (!d?.active || !sameIdentity(d, job) || await authorizeDevice(tx, d) !== true) return null
        const recipients = await resolveRecipients(tx, reference(job))
        if (!Array.isArray(recipients) || !recipients.includes(d.userId)) return null
        const value = open(d)
        // Recheck lease in the same transaction. Do not hold SQL locks during FCM I/O.
        await store.beginSend(tx, job.id, lease, now())
        return value
      })
    } catch (e) {
      return e?.code === 'PUSH_LEASE_LOST' ? {status:'lease_lost'} : retry()
    }
    if (!token) return finish('CANCELLED')
    try {
      await messaging.send({ token, notification:{title:'WhatsLandlord', body:'New message'},
        data:{kind:job.kind,messageId:job.messageId,conversationId:job.conversationId},
        android:{ttl:300000,notification:{channelId:'wl_messages',tag:job.kind+':'+job.messageId}} })
    } catch (error) {
      if (permanent.has(error?.code)) return finish('CANCELLED', 0, true)
      if (['messaging/server-unavailable','messaging/message-rate-exceeded',
           'messaging/device-message-rate-exceeded','messaging/quota-exceeded'].includes(error?.code)) return retry()
      if (['messaging/invalid-argument','messaging/mismatched-credential',
           'messaging/authentication-error','messaging/invalid-payload'].includes(error?.code)) return finish('FAILED')
      return finish('UNKNOWN')
    }
    return finish('ACCEPTED')
  }
  return Object.freeze({ register, revoke, enqueue, dispatchOne })
}
