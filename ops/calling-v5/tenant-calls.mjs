import {randomUUID} from 'node:crypto'
import {tenantClient} from './tenant-client.cjs'
const check=x=>{if(!x)throw Error('CALL_UNAVAILABLE')}
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x)
const digits=x=>typeof x==='string'&&/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(x)
const same=(a,b)=>['companyId','appUserId','deviceKey','installationId','appSessionRef'].every(k=>a[k]&&a[k]===b[k])
// All dependencies are owned by the property backend. A preview row is scoped
// to the current property login and atomically consumed before DIAL.
export function tenantCalls({authorize,findTenant,previews,signer,send=fetch}){
 async function current(session){
  const s=await authorize(session)
  check(s?.primaryManager===true&&s.subscriptionActive===true&&s.sessionActive===true&&s.accountActive===true&&s.emailVerified===true&&s.deviceApproved===true&&s.verifiedApp===true)
  check(s.expires>Date.now()&&uuid(s.companyId)&&uuid(s.appUserId)&&uuid(s.installationId))
  return {companyId:s.companyId,appUserId:s.appUserId,deviceKey:s.deviceKey,installationId:s.installationId,appSessionRef:s.appSessionRef,authorized:true}
 }
 const make=(session,s,resolveTenant)=>tenantClient({...signer,send,resolveTenant,current:async()=>{
  const again=await current(session);check(same(s,again));return again
 }})
 async function status(session){
  const s=await current(session),r=await make(session,s)('STATUS',randomUUID())
  return {companyId:s.companyId,userId:s.appUserId,deviceKey:s.deviceKey,registration:r.registration,
   outboundReady:r.registration==='REGISTERED'&&r.outboundReady===true,expires:Math.min(Date.now()+5000,r.registrationUntil||0)}
 }
 async function preview(session,b){
  check(b&&Object.keys(b).sort().join()==='contactId,contactType'&&b.contactType==='tenant'&&uuid(b.contactId))
  const s=await current(session)
  const line=await make(session,s)('STATUS',randomUUID())
  check(line.outboundReady===true&&line.registration==='REGISTERED'&&digits(line.businessE164))
  const row=await findTenant(s,b.contactId)
  check(row?.companyId===s.companyId&&row.id===b.contactId&&row.allowed===true&&row.active===true&&digits(row.e164)&&row.e164!==line.businessE164)
  check(same(s,await current(session)))
  const expires=Math.min(Date.now()+9000,line.registrationUntil-500)
  check(Number.isSafeInteger(expires)&&expires>Date.now()+1000)
  const r={operation:randomUUID(),expires,businessE164:line.businessE164,destinationE164:row.e164}
  await previews.save({...s,...b,...r})
  return r
 }
 async function confirm(session,b){
  check(b&&Object.keys(b).sort().join()==='contactId,contactType,operation'&&b.contactType==='tenant'&&uuid(b.contactId)&&uuid(b.operation))
  const s=await current(session)
  const saved=await previews.consume(s,b.operation,b.contactId)
  check(saved&&same(saved,s)&&saved.expires>Date.now()&&saved.contactId===b.contactId&&saved.contactType==='tenant'&&digits(saved.businessE164)&&digits(saved.destinationE164)&&saved.operation===b.operation)
  const request=make(session,s,async(actor,id)=>{
   const row=await findTenant(actor,id)
   check(row?.e164===saved.destinationE164&&saved.expires>Date.now())
   return row
  })
  const currentLine=await request('STATUS',randomUUID())
  check(currentLine.outboundReady===true&&currentLine.registration==='REGISTERED'&&currentLine.businessE164===saved.businessE164&&currentLine.registrationUntil>=saved.expires)
  const answer=await request('DIAL',b.operation,b.contactId)
  check(answer.businessE164===saved.businessE164&&Number.isSafeInteger(saved.expires)&&saved.expires>Date.now()&&saved.expires<=answer.expires&&uuid(answer.alias)&&answer.alias!==b.operation&&answer.expires>Date.now()&&answer.expires<=Date.now()+15000)
  check(same(s,await current(session)))
  return {alias:answer.alias,expires:saved.expires}
 }
 async function result(session,operation){
  check(uuid(operation))
  const s=await current(session)
  return make(session,s)('RESULT',operation)
 }
 return {status,preview,confirm,result}
}
