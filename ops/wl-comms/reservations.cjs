'use strict'
const {hash,uuid}=require('./verified.cjs')
const validPhone=x=>typeof x==='string' && /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(x)
const binding=r=>hash(JSON.stringify([r.operation,r.contactId,r.businessE164,r.destinationE164]))
const ensure=x=>{if(!x)throw Error('CALL_UNAVAILABLE')}
async function findTenant(scope,contactId,db) {
  if(!uuid(contactId))return null
  const rows=await db.$queryRaw`SELECT t.id,t.companyId,t.phone FROM tenants t JOIN companies c ON c.id=t.companyId
    WHERE t.id=${contactId} AND t.companyId=${scope.companyId} AND c.status='Active' AND t.status='Active'
    AND NOT EXISTS (SELECT 1 FROM restore_bin b WHERE b.entityId=t.id AND
      (b.companyId=t.companyId OR b.companyId IS NULL)) LIMIT 2`
  if(rows.length!==1 || rows[0].id!==contactId || rows[0].companyId!==scope.companyId)return null
  let e164=String(rows[0].phone??'').trim().replace(/[ .()-]/g,'')
  if(/^\d{10}$/.test(e164))e164='+1'+e164
  if(/^1\d{10}$/.test(e164))e164='+'+e164
  return validPhone(e164)?{id:contactId,companyId:scope.companyId,e164,active:true,allowed:true}:null
}
function reservations(db,row) {
  const {companyId,userId,epochId}=row
  return {
    async save(r){
      ensure(r.companyId===companyId && r.appUserId===userId && r.expires>Date.now())
      const n=await db.$executeRaw`INSERT INTO wl_voice_call
        (operation,companyId,userId,epochId,contactId,binding,expires,created,phase)
        SELECT ${r.operation},companyId,userId,epochId,${r.contactId},${binding(r)},${r.expires},${Date.now()},'PREVIEW'
        FROM wl_voice_login WHERE epochId=${epochId} AND phase='BOUND' AND expires>${Date.now()}`
      ensure(n===1)
    },
    async consume(s,operation,contactId){
      ensure(s.appUserId===userId && s.companyId===companyId && s.installationId===row.installationId &&
        s.deviceKey===row.deviceKey && s.appSessionRef===hash(row.sessionId))
      return db.$transaction(async tx=>{
        const [r]=await tx.$queryRaw`SELECT binding,expires FROM wl_voice_call WHERE epochId=${epochId}
          AND companyId=${companyId} AND userId=${userId} AND operation=${operation} AND contactId=${contactId}
          AND phase='PREVIEW' AND expires>${Date.now()} FOR UPDATE`
        if(!r)return null
        const t=await findTenant(s,contactId,tx)
        if(!t)return null
        // The confirmation host refreshes the line, then checks the immutable preview hash.
        const n=await tx.$executeRaw`UPDATE wl_voice_call SET phase='SUBMITTING' WHERE operation=${operation}
          AND epochId=${epochId} AND phase='PREVIEW' AND expires>${Date.now()}`
        ensure(n===1)
        return {...s,operation,contactType:'tenant',contactId,destinationE164:t.e164,
          businessE164:row.currentBusiness,expires:Number(r.expires),bound:r.binding}
      })
    }
  }
}
function checkedStore(db,row){
  const inner=reservations(db,row)
  return {...inner,async consume(...args){
    const r=await inner.consume(...args)
    ensure(r && binding(r)===r.bound)
    return r
  }}
}
async function outcome(db,row,operation,client,user){
  const {companyId,userId,epochId}=row
  const [prior]=await db.$queryRaw`SELECT operation FROM wl_voice_call WHERE operation=${operation}
    AND companyId=${companyId} AND userId=${userId} AND epochId=${epochId} AND phase IN ('SUBMITTING','RESERVED','UNKNOWN')`
  if(!prior)return
  const r=await client.result(user,operation)
  if(!r || !r.finished)return
  const stamp=t=>t==null ? null : new Date(t).toISOString()
  const seconds=Number(r.seconds)
  ensure(typeof r.disposition==='string' && /^[A-Z0-9_ -]{1,48}$/.test(r.disposition) &&
    Number.isSafeInteger(seconds) && seconds>=0 && r.seconds!=null)
  const start=stamp(r.started),end=stamp(r.finished)
  ensure(!start || start<=end)
  await db.$executeRaw`UPDATE wl_voice_call SET phase='OUTCOME',disposition=${r.disposition},started=${start},
    finished=${end},seconds=${seconds} WHERE operation=${operation} AND epochId=${epochId} AND phase IN ('SUBMITTING','RESERVED','UNKNOWN')`
}
module.exports={checkedStore,findTenant,outcome}
