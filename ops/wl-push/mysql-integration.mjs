// Requires an empty disposable MySQL 8 database on loopback and a generated
// property Prisma client. Never point this at a shared or production database.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { createPushService } from './push-service.mjs'
import { prismaPushStore } from './prisma-store.mjs'

const url = process.env.WL_PUSH_TEST_DATABASE_URL
const clientPath = process.env.WL_PUSH_PRISMA_CLIENT
if (!url || !clientPath) throw Error('Disposable test configuration required')
const parsed = new URL(url)
if (parsed.protocol !== 'mysql:' || parsed.hostname !== '127.0.0.1' ||
    !/^\/wl_push_test_[a-z0-9]+$/.test(parsed.pathname)) throw Error('Unsafe test database')
const require = createRequire(import.meta.url)
const { PrismaClient } = require(clientPath)
const db = new PrismaClient({ datasources: { db: { url } } })
let created = false
try {
  const [target] = await db.$queryRaw`SELECT DATABASE() AS name`
  assert.equal(target.name, parsed.pathname.slice(1))
  const [existing] = await db.$queryRaw`SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()`
  assert.equal(Number(existing.n), 0, 'Test database must be empty')
  const sql = await readFile(new URL('./mysql.sql', import.meta.url), 'utf8')
  for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) {
    await db.$executeRawUnsafe(statement)
  }
  created = true
  const actor = { userId: randomUUID(), companyId: randomUUID(), sessionId: randomUUID() }
  const installationId = randomUUID(), token = 'synthetic-fcm-device-token-12345'
  const ref = { kind: 'CHAT', companyId: actor.companyId, messageId: randomUUID(), conversationId: randomUUID() }
  const sent = []
  let allowed = true, clock = 100000
  const service = createPushService({ store: prismaPushStore(db), enabled: true, key: Buffer.alloc(32, 4),
    authenticate: async bearer => bearer === 'test' ? actor : null,
    authorizeDevice: async () => allowed,
    resolveRecipients: async () => [actor.userId],
    messaging: { async send(m) { sent.push(m); return 'mock-id' } }, now: () => clock })
  await service.register('test', { token, installationId })
  await service.register('test', { token, installationId })
  const [device] = await db.$queryRaw`SELECT * FROM wl_push_device`
  assert.equal(device.sealedToken.includes(token), false)
  await assert.rejects(db.$transaction(async tx => { await service.enqueue(tx, ref); throw Error('rollback') }))
  let [count] = await db.$queryRaw`SELECT COUNT(*) AS n FROM wl_push_delivery`
  assert.equal(Number(count.n), 0)
  await db.$transaction(tx => service.enqueue(tx, ref))
  await db.$transaction(tx => service.enqueue(tx, ref))
  ;[count] = await db.$queryRaw`SELECT COUNT(*) AS n FROM wl_push_delivery`
  assert.equal(Number(count.n), 1)
  const results = await Promise.all(Array.from({ length: 4 }, () => service.dispatchOne()))
  assert.equal(results.filter(r => r.status === 'accepted').length, 1)
  assert.equal(sent.length, 1)
  await db.$transaction(tx => service.enqueue(tx, { ...ref, messageId: randomUUID() }))
  allowed = false
  assert.equal((await service.dispatchOne()).status, 'cancelled')
  allowed = true
  await db.$transaction(tx => service.enqueue(tx, { ...ref, messageId: randomUUID() }))
  await service.revoke('test', installationId)
  assert.equal((await service.dispatchOne()).status, 'cancelled')
  await service.register('test', { token, installationId })
  await db.$transaction(tx => service.enqueue(tx, { ...ref, messageId: randomUUID() }))
  await service.register('test', { token: 'synthetic-rotated-device-token-12345', installationId })
  assert.equal((await service.dispatchOne()).status, 'cancelled')
  assert.equal(sent.length, 1)
  const journal = prismaPushStore(db)
  const lost = err => err?.code === 'PUSH_LEASE_LOST'
  const first=randomUUID(),second=randomUUID()
  await db.$transaction(tx=>service.enqueue(tx,{...ref,messageId:randomUUID()}))
  const abandoned=await journal.transaction(tx=>journal.claim(tx,first,clock))
  clock+=120001
  await assert.rejects(journal.transaction(tx=>journal.beginSend(tx,abandoned.id,first,clock)),lost)
  const reclaimed=await journal.transaction(tx=>journal.claim(tx,second,clock))
  assert.equal(reclaimed.id,abandoned.id)
  await assert.rejects(journal.transaction(tx=>journal.finish(tx,abandoned.id,first,'ACCEPTED',0)),lost)
  await journal.transaction(tx=>journal.beginSend(tx,reclaimed.id,second,clock))
  clock+=120001
  assert.equal((await service.dispatchOne()).status,'empty')
  const [held]=await db.$queryRaw`SELECT state FROM wl_push_delivery WHERE id=${abandoned.id}`
  assert.equal(held.state,'UNKNOWN')
  assert.equal(sent.length,1)
  console.log('PASS expired lease reclaimed before I/O, stale writer blocked and uncertain send held')
  console.log('MySQL 8 integration PASS: migration, rollback, deduplication, concurrent claims, ACL, logout, rotation')
} finally {
  if (created) {
    await db.$executeRawUnsafe('DROP TABLE wl_push_delivery')
    await db.$executeRawUnsafe('DROP TABLE wl_push_device')
  }
  await db.$disconnect()
}
