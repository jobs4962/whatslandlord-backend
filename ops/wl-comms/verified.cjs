'use strict'
const {createHash}=require('node:crypto')
const {ownershipRegistry}=require('../wl-sms-contacts.cjs')
const hash=s=>createHash('sha256').update(s).digest('hex')
const uuid=s=>typeof s==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s)
const validRef=r=>typeof r==='string' && r.length>0 && r.length<=256 && !/[\x00-\x1f]/.test(r)
function check(ok){if(!ok)throw Error('RECEIPT_UNAVAILABLE')}

// Only the verification worker has write permission. The reference is opaque.
// readEvent must read the authoritative, authenticated issuer record by reference.
function trustedReader(issuer,readEvent) {
  check(typeof issuer==='string' && /^[a-z0-9.-]{1,100}$/.test(issuer) && typeof readEvent==='function')
  return async reference=>{
    check(validRef(reference))
    const e=await readEvent(reference)
    check(e?.issuer===issuer && e.reference===reference && e.verified===true &&
      Number.isSafeInteger(e.verifiedAt) && e.verifiedAt>0 && e.verifiedAt<=Date.now() &&
      Number.isSafeInteger(e.validUntil) && e.validUntil>Date.now())
    return Object.freeze({...e})
  }
}
function phoneVerification({issuer,readEvent,...deps}) {
  return ownershipRegistry({...deps,readVerifiedEvent:trustedReader(issuer,readEvent)})
}
function voiceVerification({issuer,readEvent,prisma,isPropertySessionActive}) {
  const read=trustedReader(issuer,readEvent)
  async function approve(actor,reference){
    const e=await read(reference)
    const {companyId,userId,sessionId,deviceKey,installationId,verifiedAt,validUntil}=e
    check(e.purpose==='WHATS_LANDLORD_VOICE' && e.appVerified===true && e.emailVerified===true &&
      e.deviceApproved===true && [companyId,userId,sessionId,installationId].every(uuid) &&
      typeof deviceKey==='string' && /^sha256:[a-f0-9]{64}$/.test(deviceKey) &&
      companyId===actor.companyId && userId===actor.userId && sessionId===actor.sessionId &&
      actor.roleName==='Property Manager' && actor.isPrimary===true && actor.exp*1000>Date.now() &&
      e.email===actor.email && !!actor.email && await isPropertySessionActive(actor)===true)
    const receipt=hash(JSON.stringify([issuer,reference])), emailHash=hash(e.email.trim().toLowerCase())
    await prisma.$executeRaw`INSERT INTO wl_voice_devices
      (sessionId,companyId,userId,installationId,deviceKey,emailHash,receipt,verifiedAt,validUntil)
      VALUES (${sessionId},${companyId},${userId},${installationId},${deviceKey},${emailHash},${receipt},${verifiedAt},${validUntil})
      ON DUPLICATE KEY UPDATE receipt=receipt`
    const rows=await prisma.$queryRaw`SELECT receipt FROM wl_voice_devices WHERE sessionId=${sessionId}
      AND userId=${userId} AND companyId=${companyId} AND installationId=${installationId} AND deviceKey=${deviceKey}
      AND emailHash=${emailHash} AND receipt=${receipt} AND revokedAt IS NULL AND validUntil>${Date.now()}`
    check(rows.length===1 && rows[0].receipt===receipt)
    return true
  }
  async function withdraw(reference){
    check(validRef(reference))
    const receipt=hash(JSON.stringify([issuer,reference]))
    return (await prisma.$executeRaw`UPDATE wl_voice_devices SET revokedAt=${Date.now()} WHERE receipt=${receipt} AND revokedAt IS NULL`)===1
  }
  return Object.freeze({approve,withdraw})
}
module.exports={hash,uuid,phoneVerification,voiceVerification}
