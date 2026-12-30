// In-process only. One communications receipt pins the approved channel before
// either store can receive a message. No provider client, timer or extra queue.
import {createHash,randomUUID} from 'node:crypto'
import {uuid} from '../active-resident.mjs'

const check=v=>{if(!v)throw Error('Delivery unavailable')}
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const scopeKeys=['organizationId','companyId','tenantId','tenantLinkId','contactId',
 'leaseId','unitId','propertyId','residentUserId','userId','communicationsUserId']
// Direct-only specialization. The existing automatic delivery path stays separate.
export function deliveryRoute({db,manager:g}){
 const {tenantId,organizationId}=g
 const scope=hash(scopeKeys.map(k=>g[k]))
 // One key per organization, as for Message.clientRequestId. The body, session
 // bearer, phone number and policy response never enter route metadata.
 async function lookup(tx,id){
  const rows=await tx.$queryRaw`SELECT status,detail FROM "CommunicationReceipt"
   WHERE "organizationId"=${organizationId}::uuid AND source='TENANT_DELIVERY' AND reference=${id}`
  check(rows.length<=1)
  if(!rows.length)return null
  const [{status,detail}]=rows
  check(detail.scope===scope&&uuid(detail.messageId)&&status==='SMS')
  return {...detail,channel:status}
 }
 function wrap(h,s,verify){
  const read=async(id,route)=>{
   check(route?.channel==='SMS')
   return {...await h.operation(s,tenantId,id),channel:'SMS'}
  }
  async function operation(_s,_t,id){
   check(uuid(id))
   await verify()
   return read(id,await lookup(db,id))
  }
  async function eligibility(_s,_t,channel='SMS'){
   check(channel==='SMS')
   await verify()
   return {...await h.eligibility(s,tenantId,channel),channel}
  }
  async function send(_s,_t,input){
   const {clientRequestId:id}=input
   check(uuid(id)&&Object.keys(input).every(k=>['clientRequestId','body'].includes(k)))
   const body=input.body?.trim()
   check(body&&body.length<=1600&&body.isWellFormed()&&!body.includes('\0'))
   await verify()
   const intent=hash([body,null])
   const repeat=route=>{check(route.intent===intent);return read(id,route)}
   const old=await lookup(db,id)
   if(old)return repeat(old)
   const proof={channel:'SMS',revisionId:g.revisionId}
   const gate=await h.eligibility(s,tenantId,proof.channel)
   if(!gate.allowed)return gate
   const detail={scope,intent,messageId:randomUUID(),revisionId:proof.revisionId}
   const claim=await db.$transaction(async tx=>{
    const existing=await tx.message.findFirst({where:{organizationId,clientRequestId:id},select:{id:true}})
    if(existing)return {route:await lookup(tx,id),fresh:false}
    const added=await tx.$executeRaw`INSERT INTO "CommunicationReceipt"
      ("organizationId",source,reference,status,version,detail)
      VALUES (${organizationId}::uuid,'TENANT_DELIVERY',${id},${proof.channel},1,${JSON.stringify(detail)}::jsonb)
      ON CONFLICT DO NOTHING`
    const route=await lookup(tx,id)
    check(route&&route.intent===intent)
    return {route,fresh:added===1}
   })
   if(!claim.route)throw Error('Existing carrier operation requires reconciliation')
   if(!claim.fresh)return repeat(claim.route)
   return {...await h.send(s,tenantId,input),channel:claim.route.channel}
  }
  return Object.freeze({...h,eligibility,send,operation})
 }
 return {wrap}
}
