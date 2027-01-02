'use strict'
// Bind this to the existing worker. No scheduler, public webhook or device authority here.
const {bindWorker}=require('../wl-push/worker.cjs')
const {inboxRef}=require('../wl-push/sms-event.cjs')
const {createCallingV5Host}=require('../wl-calling-v5-host.cjs')
const {uuid}=require('./verified.cjs')

function inboxLookup(readInbox){
  if(typeof readInbox!=='function')return undefined
  return async(tx,input)=>{
    const ref=inboxRef(input)
    if(!ref)return []
    const rows=await readInbox(tx,Object.freeze(ref))
    if(!Array.isArray(rows) || rows.length!==1)return []
    const r=rows[0]
    if(!r || r.companyId!==ref.companyId || r.messageId!==ref.messageId || r.conversationId!==ref.conversationId ||
      ![r.managerId,r.tenantId,r.assignmentId].every(uuid) || r.assignmentId!==r.currentAssignmentId ||
      r.managerId!==r.currentManagerId || r.channel!=='SMS' || r.direction!=='INBOUND' ||
      r.receipt!=='PROCESSED' || r.status!=='RECEIVED' || r.binding!=='BOUND' ||
      r.isControl!==false || r.read!==false || r.recipientAuthorized!==true || r.attachmentCount!==0)return []
    const tenant=await tx.tenant.findFirst({where:{id:r.tenantId,companyId:ref.companyId,status:'Active'},
      select:{id:true,companyId:true}})
    if(!tenant||tenant.id!==r.tenantId||tenant.companyId!==ref.companyId)return []
    const removed=await tx.$queryRaw`SELECT entityId FROM restore_bin WHERE entityId IN (${r.tenantId},${r.managerId})
      AND (companyId=${ref.companyId} OR companyId IS NULL) LIMIT 1`
    if(removed.length)return []
    return [{...ref,channel:r.channel,managerId:r.managerId,direction:r.direction,status:r.status,
      receipt:r.receipt,binding:r.binding,isControl:r.isControl,read:r.read,assignmentCurrent:true,
      recipientAuthorized:r.recipientAuthorized}]
  }
}
function createWorker({prisma,readInbox,firebaseApp,getMessaging}){
  const {computeCompanySubscriptionState}=require('../../dist/services/auth.service.js')
  const {communicationsKeysReady}=require('../../dist/config/env.js')
  const {isPropertySessionActive,reconcilePropertySessions}=require('../../dist/services/communicationsSessions.js')
  const host=createCallingV5Host({prisma,isPropertySessionActive,computeCompanySubscriptionState})
  const push=bindWorker({prisma,computeCompanySubscriptionState,keysReady:communicationsKeysReady,
    firebaseApp,getMessaging,lookupInbound:inboxLookup(readInbox)})
  return Object.freeze({
    async accept(saved){
      const ref=inboxRef(saved)
      if(!ref)return {status:'ignored'}
      if(!push.enabled||!readInbox)return {status:'disabled'}
      return prisma.$transaction(tx=>push.enqueueInbound(tx,ref))
    },
    async recover(){
      if(!communicationsKeysReady||process.env.WL_PROPERTY_SESSIONS!=='durable')throw Error('SESSIONS_HELD')
      const sessions=await reconcilePropertySessions(host.revokeSession)
      const voice=await host.recover()
      return {sessions,voice}
    },
    async dispatch(limit=20){return push.tick(limit)}
  })
}
module.exports={inboxLookup,createWorker}
