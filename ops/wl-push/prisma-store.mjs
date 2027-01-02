// MySQL 8. Calls that accept tx participate in the owner's transaction.
const lost = () => { throw Object.assign(Error('Push lease lost'), { code:'PUSH_LEASE_LOST' }) }
const conflict = () => { throw Object.assign(Error('Push registration unavailable'), { code:'PUSH_CONFLICT' }) }
const active = v => v === true || v === 1 || v === 1n

export function prismaPushStore(prisma, { retiredSession } = {}) {
  const transaction = fn => prisma.$transaction(fn, { isolationLevel:'ReadCommitted' })
  async function register(tx, d) {
    // Lock both existing associations. Unique token and active installation indexes
    // also arbitrate simultaneous first registrations. No identity takeover by upsert.
    const rows = await tx.$queryRaw`SELECT id,companyId,userId,sessionId,installationId,tokenHash,active
      FROM wl_push_device WHERE tokenHash=${d.tokenHash} OR activeInstallation=${d.installationId}
      ORDER BY id FOR UPDATE`
    let keep
    for (const old of rows) {
      if (!active(old.active)) continue
      const same = ['companyId','userId','sessionId','installationId'].every(k => old[k] === d[k])
      if (same && old.tokenHash === d.tokenHash) { keep = old.id; continue }
      if (!same && await retiredSession?.(tx,old) !== true) conflict()
      await tx.$executeRaw`UPDATE wl_push_device SET active=0,sealedToken=NULL,updatedAt=${BigInt(d.at)}
        WHERE id=${old.id}`
    }
    if (keep) {
      await tx.$executeRaw`UPDATE wl_push_device SET sealedToken=${d.sealedToken},updatedAt=${BigInt(d.at)}
        WHERE id=${keep}`
      return
    }
    // A fresh device id prevents old queued items following any reassignment.
    const reused = rows.find(row=>row.tokenHash === d.tokenHash)
    if (reused) {
      await tx.$executeRaw`UPDATE wl_push_device SET id=${d.id},companyId=${d.companyId},userId=${d.userId},
        sessionId=${d.sessionId},installationId=${d.installationId},sealedToken=${d.sealedToken},
        updatedAt=${BigInt(d.at)},active=1 WHERE id=${reused.id} AND active=0`
    } else {
      await tx.$executeRaw`INSERT INTO wl_push_device
        (id,companyId,userId,sessionId,installationId,tokenHash,sealedToken,active,updatedAt)
        VALUES (${d.id},${d.companyId},${d.userId},${d.sessionId},${d.installationId},
        ${d.tokenHash},${d.sealedToken},1,${BigInt(d.at)})`
    }
  }
  async function revoke(tx, a, installationId, at) {
    await tx.$executeRaw`UPDATE wl_push_device SET active=0,sealedToken=NULL,updatedAt=${BigInt(at)}
      WHERE companyId=${a.companyId} AND userId=${a.userId} AND sessionId=${a.sessionId}
      AND installationId=${installationId} AND active=1`
  }
  async function enqueue(tx, r, userId, at) {
    await tx.$executeRaw`INSERT INTO wl_push_delivery
      (id,deviceId,companyId,userId,sessionId,kind,messageId,conversationId,state,attempts,nextAt,leaseUntil)
      SELECT UUID(),d.id,d.companyId,d.userId,d.sessionId,${r.kind},${r.messageId},${r.conversationId},'PENDING',0,${BigInt(at)},0
      FROM wl_push_device AS d WHERE d.companyId=${r.companyId} AND d.userId=${userId} AND d.active=1
      ON DUPLICATE KEY UPDATE id=wl_push_delivery.id`
  }
  async function claim(tx, lease, at) {
    // A lost worker during provider I/O has an indeterminate outcome. Hold for review.
    await tx.$executeRaw`UPDATE wl_push_delivery SET state='UNKNOWN',leaseToken=NULL,leaseUntil=0
      WHERE state='SENDING' AND leaseUntil<=${BigInt(at)}`
    await tx.$executeRaw`UPDATE wl_push_delivery SET state='FAILED',leaseToken=NULL,leaseUntil=0
      WHERE state='LEASED' AND leaseUntil<=${BigInt(at)} AND attempts>=5`
    const rows = await tx.$queryRaw`SELECT * FROM wl_push_delivery
      WHERE ((state IN ('PENDING','RETRY') AND nextAt<=${BigInt(at)}) OR
      (state='LEASED' AND leaseUntil<=${BigInt(at)})) AND attempts<5
      ORDER BY nextAt,id LIMIT 1 FOR UPDATE SKIP LOCKED`
    if (!rows.length) return null
    const job = rows[0]
    await tx.$executeRaw`UPDATE wl_push_delivery SET state='LEASED',attempts=attempts+1,
      leaseToken=${lease},leaseUntil=${BigInt(at + 120000)} WHERE id=${job.id}`
    return { ...job, attempts:Number(job.attempts) + 1 }
  }
  async function device(tx, id) {
    const rows = await tx.$queryRaw`SELECT * FROM wl_push_device WHERE id=${id} FOR SHARE`
    return rows.length ? { ...rows[0], active:active(rows[0].active) } : null
  }
  async function beginSend(tx, id, lease, at) {
    const count = await tx.$executeRaw`UPDATE wl_push_delivery SET state='SENDING', leaseUntil=${BigInt(at+120000)}
      WHERE id=${id} AND state='LEASED' AND leaseToken=${lease} AND leaseUntil>${BigInt(at)}`
    if (count !== 1) lost()
  }
  async function finish(tx, id, lease, state, nextAt) {
    const count = await tx.$executeRaw`UPDATE wl_push_delivery SET state=${state},nextAt=${BigInt(nextAt)},
      leaseToken=NULL,leaseUntil=0 WHERE id=${id} AND state IN ('LEASED','SENDING') AND leaseToken=${lease}`
    if (count !== 1) lost()
  }
  async function invalidate(tx, id, userId, companyId, sessionId, at) {
    await tx.$executeRaw`UPDATE wl_push_device SET active=0,sealedToken=NULL,updatedAt=${BigInt(at)}
      WHERE id=${id} AND userId=${userId} AND companyId=${companyId} AND sessionId=${sessionId}`
  }
  return Object.freeze({ transaction,register,revoke,enqueue,claim,device,beginSend,finish,invalidate })
}
