import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createPushService } from './push-service.mjs'
import { chatRecipients } from './chat-recipients.mjs'

function fixture(enabled = true) {
  const actor = { userId: randomUUID(), companyId: randomUUID(), sessionId: randomUUID() }
  const installationId = randomUUID(), messageId = randomUUID(), conversationId = randomUUID()
  const ref = { kind: 'CHAT', companyId: actor.companyId, messageId, conversationId }
  const state = { devices: new Map(), jobs: new Map() }
  const sent = []
  let time = 1000, authorized = true, recipients = [actor.userId], failure
  const store = {
    transaction: async fn => fn(state),
    async register(s, d) {
      const old = [...s.devices.values()].find(x => x.tokenHash === d.tokenHash)
      if (old?.active && ['userId','companyId','sessionId','installationId'].some(k => old[k] !== d[k])) throw Error('conflict')
      if (old?.active) { old.sealedToken = d.sealedToken; return }
      for (const x of s.devices.values()) if (['userId','companyId','sessionId','installationId'].every(k => x[k] === d[k])) x.active = false
      s.devices.set(d.id, { ...d, active: true })
    },
    async revoke(s, a, i) {
      for (const d of s.devices.values()) if (['userId','companyId','sessionId'].every(k => d[k] === a[k]) && d.installationId === i) d.active = false
    },
    async enqueue(s, r, userId) {
      for (const d of s.devices.values()) {
        if (!d.active || d.companyId !== r.companyId || d.userId !== userId) continue
        const id = [r.kind,r.messageId,d.id].join(':')
        if (!s.jobs.has(id)) s.jobs.set(id, { id, ...r, deviceId: d.id, userId, sessionId: d.sessionId, state: 'PENDING', attempts: 0, nextAt: 0 })
      }
    },
    async claim(s, lease, at) {
      const j = [...s.jobs.values()].find(j => ['PENDING','RETRY'].includes(j.state) && j.nextAt <= at)
      if (!j) return null
      Object.assign(j, { state: 'LEASED', lease, attempts: j.attempts + 1 })
      return { ...j }
    },
    async device(s, id) { return s.devices.get(id) },
    async beginSend(s,id,lease) {
      const job = s.jobs.get(id)
      if (job.lease !== lease) throw Object.assign(Error(), {code:'PUSH_LEASE_LOST'})
      job.state = 'SENDING'
    },
    async finish(s, id, lease, state, nextAt) {
      const j = s.jobs.get(id)
      assert.equal(j.lease, lease)
      Object.assign(j, { state, nextAt })
    },
    async invalidate(s, id, userId, companyId, sessionId) {
      const d = s.devices.get(id)
      if (d && d.userId === userId && d.companyId === companyId && d.sessionId === sessionId) d.active = false
    }
  }
  const service = createPushService({ store, key: Buffer.alloc(32, 7), enabled, now: () => time,
    authenticate: async bearer => bearer === 'valid' ? actor : bearer === 'other' ? { ...actor, userId: randomUUID() } : null,
    authorizeDevice: async () => authorized,
    resolveRecipients: async () => recipients,
    messaging: { async send(m) { if (failure) throw failure; sent.push(m); return 'provider-id' } }
  })
  return { actor, installationId, ref, state, sent, service, store, token: 'test-device-token-123456789',
    time: t => { time = t }, authorize: v => { authorized = v }, recipients: v => { recipients = v }, fail: e => { failure = e } }
}

test('register validates authentication, IDs and token', async () => {
  const f = fixture()
  await assert.rejects(f.service.register('bad', { token: f.token, installationId: f.installationId }))
  await assert.rejects(f.service.register('valid', { token: 'bad', installationId: f.installationId }))
  await assert.rejects(f.service.register('valid', { token: f.token, installationId: 'bad' }))
  f.authorize(false)
  await assert.rejects(f.service.register('valid', { token: f.token, installationId: f.installationId }))
})
test('token is encrypted and dispatch contains no message body or phone', async () => {
  const f = fixture()
  await f.service.register('valid', { token: f.token, installationId: f.installationId })
  const d = [...f.state.devices.values()][0]
  assert.ok(!JSON.stringify(d).includes(f.token))
  await f.service.enqueue(f.state, f.ref)
  assert.equal((await f.service.dispatchOne()).status, 'accepted')
  assert.equal(f.sent[0].token, f.token)
  assert.deepEqual(f.sent[0].notification, { title: 'WhatsLandlord', body: 'New message' })
  assert.deepEqual(f.sent[0].data, { kind: 'CHAT', messageId: f.ref.messageId, conversationId: f.ref.conversationId })
})
test('duplicate events enqueue one delivery and retries do not requeue accepted work', async () => {
  const f = fixture()
  await f.service.register('valid', { token: f.token, installationId: f.installationId })
  await f.service.enqueue(f.state, f.ref); await f.service.enqueue(f.state, f.ref)
  assert.equal(f.state.jobs.size, 1)
  await f.service.dispatchOne()
  assert.equal((await f.service.dispatchOne()).status, 'empty')
  assert.equal(f.sent.length, 1)
})
test('revoked session, changed ACL and removed recipient cancel pending deliveries', async () => {
  for (const mode of ['logout','session','acl']) {
    const f = fixture()
    await f.service.register('valid', { token: f.token, installationId: f.installationId })
    await f.service.enqueue(f.state, f.ref)
    if (mode === 'logout') await f.service.revoke('valid', f.installationId)
    if (mode === 'session') f.authorize(false)
    if (mode === 'acl') f.recipients([])
    assert.equal((await f.service.dispatchOne()).status, 'cancelled', mode)
    assert.equal(f.sent.length, 0)
  }
})
test('cross-company devices are excluded', async () => {
  const f = fixture()
  await f.service.register('valid', { token: f.token, installationId: f.installationId })
  await f.service.enqueue(f.state, { ...f.ref, companyId: randomUUID() })
  assert.equal(f.state.jobs.size, 0)
})
test('refresh revokes the previous token and conflicting ownership is rejected', async () => {
  const f = fixture()
  await f.service.register('valid', { token: f.token, installationId: f.installationId })
  await f.service.enqueue(f.state, f.ref)
  await assert.rejects(f.service.register('other', { token: f.token, installationId: f.installationId }))
  await f.service.register('valid', { token: 'new-device-token-123456789', installationId: f.installationId })
  assert.equal((await f.service.dispatchOne()).status, 'cancelled')
  await f.service.enqueue(f.state, { ...f.ref, messageId: randomUUID() })
  assert.equal((await f.service.dispatchOne()).status, 'accepted')
  assert.equal(f.sent[0].token, 'new-device-token-123456789')
})
test('invalid tokens are invalidated without retry', async () => {
  const f = fixture()
  await f.service.register('valid', { token: f.token, installationId: f.installationId })
  await f.service.enqueue(f.state, f.ref)
  f.fail(Object.assign(Error('unregistered'), { code: 'messaging/registration-token-not-registered' }))
  assert.equal((await f.service.dispatchOne()).status, 'invalid_token')
  assert.equal([...f.state.devices.values()][0].active, false)
  assert.equal((await f.service.dispatchOne()).status, 'empty')
})
test('temporary errors back off and stop after five attempts', async () => {
  const f = fixture()
  await f.service.register('valid', { token: f.token, installationId: f.installationId })
  await f.service.enqueue(f.state, f.ref)
  f.fail(Object.assign(Error('unavailable'), {code:'messaging/server-unavailable'}))
  for (let i = 1; i <= 5; i++) {
    f.time(i * 1000000)
    assert.equal((await f.service.dispatchOne()).status, i === 5 ? 'failed' : 'retry')
  }
  assert.equal((await f.service.dispatchOne()).status, 'empty')
})
test('disabled service never enqueues or sends', async () => {
  const f = fixture(false)
  await assert.rejects(f.service.register('valid', { token: f.token, installationId: f.installationId }))
  await f.service.enqueue(f.state, f.ref)
  assert.equal(f.state.jobs.size, 0)
  assert.equal((await f.service.dispatchOne()).status, 'disabled')
})
test('invalid references fail closed', async () => {
  const f = fixture()
  await assert.rejects(f.service.enqueue(f.state, { ...f.ref, companyId: 'foreign' }))
  await assert.rejects(f.service.enqueue(f.state, { ...f.ref, kind: 'OTHER' }))
})

test('chat resolver binds message, conversation, company and current ACL', async () => {
  const companyId = randomUUID(), messageId = randomUUID(), conversationId = randomUUID()
  const tenantId = randomUUID(), userId = randomUUID(), senderId = randomUUID()
  const ref = { kind: 'CHAT', companyId, messageId, conversationId }
  let allowed = true, message = { senderId, recipientRole: 'TENANT', recipientId: tenantId }
  const tx = {
    chatMessage: { findFirst: async q => {
      assert.deepEqual(q.where, { id: messageId, companyId, conversationId, status: { in: ['SENT','DELIVERED'] } })
      return message
    } },
    conversation: { findFirst: async q => {
      assert.equal(q.where.companyId, companyId)
      return { participantType: 'TENANT', tenantId, ownerId: null, staffId: null }
    } },
    tenant: { findFirst: async q => { assert.equal(q.where.companyId, companyId); return { email: 'tenant@example.test' } } },
    user: { findMany: async q => { assert.equal(q.where.companyId, companyId); return [{ id: userId }] } }
  }
  const resolve = chatRecipients({ canRead: async () => allowed })
  assert.deepEqual(await resolve(tx, ref), [userId])
  allowed = false
  assert.deepEqual(await resolve(tx, ref), [])
  allowed = true; message = { ...message, recipientId: randomUUID() }
  assert.deepEqual(await resolve(tx, ref), [])
  assert.deepEqual(await resolve(tx, { ...ref, kind: 'SMS' }), [])
})

test('only boolean true allows registration or dispatch', async () => {
  for (const enabled of ['false','true',1,null]) {
    const f = fixture(enabled)
    await assert.rejects(f.service.register('valid', f))
    await f.service.enqueue(f.state, null)
    assert.equal((await f.service.dispatchOne()).status,'disabled')
    assert.equal(f.state.devices.size,0)
  }
})
async function ready() {
  const f = fixture()
  await f.service.register('valid', f)
  await f.service.enqueue(f.state, f.ref)
  return f
}
test('token storage is bound to the installation',async () => {
  const f = await ready()
  ;[...f.state.devices.values()][0].installationId = randomUUID()
  assert.equal((await f.service.dispatchOne()).status,'retry')
  assert.equal(f.sent.length,0)
})
test('receipt failure after acceptance never requeues the accepted message',async () => {
  const f = await ready()
  f.store.finish = async () => { throw Error('database unavailable') }
  assert.equal((await f.service.dispatchOne()).status,'receipt_pending')
  assert.equal([...f.state.jobs.values()][0].state,'SENDING')
  assert.equal((await f.service.dispatchOne()).status,'empty')
  assert.equal(f.sent.length,1)
})
test('uncertain provider result is held instead of sent again', async () => {
  const f = await ready()
  f.fail(Error('connection interrupted'))
  assert.equal((await f.service.dispatchOne()).status, 'unknown')
  f.time(9000000)
  assert.equal((await f.service.dispatchOne()).status, 'empty')
})
test('lost lease prevents a stale send and stale result writes',async () => {
  for (const stage of ['beginSend','finish','retry','invalid']) {
    const f = await ready()
    f.store[stage === 'beginSend' ? stage : 'finish'] =
      async () => { throw Object.assign(Error(),{code:'PUSH_LEASE_LOST'}) }
    if (stage === 'retry') f.fail({code:'messaging/server-unavailable'})
    if (stage === 'invalid') f.fail({code:'messaging/registration-token-not-registered'})
    assert.equal((await f.service.dispatchOne()).status,'lease_lost')
    assert.equal(f.sent.length,stage === 'finish' ? 1 : 0)
    assert.equal([...f.state.devices.values()][0].active,true)
  }
})

test('read or unsupported SMS events cannot produce a notification',async () => {
  const {smsRecipients,inboxRef}=await import('./sms-event.cjs').then(m=>m.default)
  const ref={kind:'SMS',messageId:randomUUID(),conversationId:randomUUID(),companyId:randomUUID()}
  const proof={...ref,managerId:randomUUID(),direction:'INBOUND',channel:'SMS',status:'RECEIVED',receipt:'PROCESSED',
    assignmentCurrent:true,recipientAuthorized:true,binding:'BOUND',isControl:false,read:false}
  const tx={user:{findFirst:async q=>({id:q.where.id,companyId:q.where.companyId})}}
  const resolve=rows=>smsRecipients(async()=>rows)(tx,ref)
  assert.deepEqual(inboxRef({...ref,body:'private',token:'not-a-ref'}), ref)
  assert.equal(inboxRef({...ref,kind:'CHAT'}),null)
  assert.deepEqual(await smsRecipients()(tx,ref),[])
  assert.deepEqual(await resolve([proof]),[proof.managerId])
  assert.deepEqual(await resolve([proof,proof]),[])
  for (const [k,v] of Object.entries({direction:'OUTBOUND',channel:'MMS',status:'DRAFT',receipt:'UNKNOWN',
      assignmentCurrent:false,recipientAuthorized:false,binding:null,isControl:true,read:true,companyId:randomUUID(),
      conversationId:randomUUID(),messageId:randomUUID()})) {
    assert.deepEqual(await resolve([{...proof,[k]:v}]),[],k)
  }
})
test('unread chat with manager recipient excludes the sender and checks each account', async () => {
  const ref={kind:'CHAT',companyId:randomUUID(),messageId:randomUUID(),conversationId:randomUUID()}
  const senderId=randomUUID(),permitted=randomUUID(),blocked=randomUUID(), calls=[]
  const resolve=chatRecipients({canRead:async (_,actor)=>{calls.push(actor.userId);return actor.userId===permitted}})
  const tx={chatMessage:{findFirst:async()=>({recipientRole:'MANAGER',recipientId:'OFFICE',senderId})},
    conversation:{findFirst:async()=>({participantType:'TENANT',tenantId:randomUUID()})},
    user:{findMany:async()=>[senderId,permitted,blocked].map(id=>({id}))}}
  assert.deepEqual(await resolve(tx,ref),[permitted])
  assert.deepEqual(calls,[permitted,blocked])
})
test('worker can remain mounted while the release switch is off',async()=>{
  const {bindWorker}=await import('./worker.cjs').then(m=>m.default)
  const old=process.env.WL_MESSAGE_PUSH
  try {
    delete process.env.WL_MESSAGE_PUSH
    const worker=bindWorker({})
    assert.equal(worker.enabled,false)
    assert.deepEqual(await worker.tick(),{})
    assert.deepEqual(await worker.enqueueInbound(),{status:'disabled'})
  } finally {if (old===undefined) delete process.env.WL_MESSAGE_PUSH;else process.env.WL_MESSAGE_PUSH=old}
})
