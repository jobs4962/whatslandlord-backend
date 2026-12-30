// Server side only. No provider client, queue, timer, public callback or service credential.
import {createHash} from 'node:crypto'
import {qa34} from './qa34.mjs'
import {activeResident,uuid} from './runtime/active-resident.mjs'
import {tenantConversations} from './runtime/conversations/tenant-conversations.mjs'
import {currentManager} from './runtime/conversations/conversation-http.mjs'
import {deliveryRoute} from './runtime/conversations/delivery-route.mjs'

const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const same=(a,b,keys)=>keys.every(k=>a?.[k]===b?.[k])
const due=t=>Number.isSafeInteger(t)&&t>Date.now()
const eligible=n=>typeof n==='string'&&/^\+[1-9]\d{7,14}$/.test(n)&&!n.endsWith('3040')
const text=s=>typeof s==='string'&&s.length<=1600&&s.trim()&&s.isWellFormed()&&!s.includes('\0')
class Hold extends Error {constructor(status){super('Unavailable');this.status=status}}
const check=(v,status=403)=>{if(!v)throw new Hold(status)}
const one=rows=>{check(Array.isArray(rows)&&rows.length===1);return rows[0]}
const identity=['companyId','userId','organizationId','communicationsUserId','sessionId','tenantId','contactId',
 'tenantLinkId','residentUserId','leaseId','unitId','propertyId','verifiedPhoneId','phoneNumberId']
const grantKeys=['registrationId','programId','consentReceiptId','providerAccountId']
const actions={
 smsPreview:['conversationId','clientRequestId','body'],
 smsConfirm:['conversationId','clientRequestId','body','confirm'],
 smsStatus:['conversationId','clientRequestId'],
 smsThreads:['conversationId'],
 smsMessages:['conversationId','threadId'],
 smsRead:['conversationId','messageId']
}
const token=a=>createHash('sha256').update(a.sessionId).digest('hex')
const scoped=(p,a)=>same(p,a,identity)&&same(p,a,['appSessionRef','conversationId','verifiedE164','sender'])
const select=(a,keys)=>Object.fromEntries(keys.map(k=>[k,a[k]]))
const publicStatus=r=>({state:r.status,channel:r.channel,needsReconciliation:r.needsReconciliation===true,...(r.failure?{failure:r.failure}:{})})
export function directTenantMessaging(d={}){
 const {db,property,messaging,checkSession,chatIsolationReady,assigned,resolveBinding,assertChatAllowed,policy}=d
 const active=d.enabled===true
 const guarded=async s=>{
  check(active,503)
  check(s?.roleName==='Property Manager'&&s.isPrimary===true&&[s.userId,s.companyId,s.sessionId].every(uuid)&&
   due(s.exp*1000)&&await checkSession(s)===true)
  check(await chatIsolationReady()===true,503)
 }
 async function authority(tx,s,conversationId,selectedTenant){
  await guarded(s)
  const a=await assigned(s,await resolveBinding(s))
  check(a?.propertySessionId===s.sessionId&&a.appSessionRef===token(s)&&same(a,s,['userId','companyId','roleId'])&&
    a.ownsActiveNumber===true&&a.primaryManager===true&&a.sessionActive===true&&a.companyLinkApproved===true&&
    due(a.expires)&&eligible(a.businessE164))
  const {companyId,organizationId}=a
  await currentManager(tx,s)
  let tenantId=selectedTenant
  if(tenantId){
   // A manager may have no app conversation yet. Never create a chat row.
   const id=await tenantContextId(tx,s,tenantId)
   check(conversationId===id)
  }else{
   const c=await tx.conversation.findFirst({where:{id:conversationId,companyId,status:'ACTIVE',participantType:'TENANT'}})
   check(c?.id===conversationId&&c.companyId===companyId&&uuid(c.tenantId)&&!c.ownerId&&!c.staffId&&
     c.status==='ACTIVE'&&c.participantType==='TENANT')
   tenantId=c.tenantId
  }
  const resident=one(await tx.$queryRaw`SELECT u.id AS residentUserId,t.smsOptIn FROM tenants t
    JOIN users u ON u.companyId=t.companyId AND u.email=t.email AND u.status='Active'
    JOIN roles r ON r.id=u.roleId AND r.name='Tenant' WHERE t.companyId=${companyId}
    AND t.id=${tenantId} AND t.status='Active' LIMIT 2`)
  const {residentUserId}=resident
  const person=await activeResident(tx,{companyId,userId:residentUserId,occurredAt:Date.now()})
  check(person?.tenant===tenantId&&person.actor!==s.userId&&eligible(person.phone)&&person.phone!==a.businessE164)
  check(await assertChatAllowed({companyId,roleName:'MANAGER'},{companyId,roleName:'TENANT'})===true)
  const co=one(await db.whatsLandlordCompanyLink.findMany({where:{organizationId,companyId,revokedAt:null},take:2}))
  const link=one(await db.whatsLandlordTenantLink.findMany({where:{organizationId,companyLinkId:co.id,tenantId,revokedAt:null},
   include:{contact:true},take:2}))
  check(link.contact?.organizationId===organizationId&&link.contact.id===link.contactId&&
    link.contact.type==='RESIDENT'&&link.contact.phoneE164===person.phone)
  const scope={...select(a,['companyId','organizationId','userId','communicationsUserId','sessionId','phoneNumberId','appSessionRef']),
   conversationId,residentUserId,tenantId,tenantLinkId:link.id,contactId:link.contactId,
   ...select(person,['leaseId','propertyId','unitId']),verifiedE164:person.phone,sender:a.businessE164}
  const p=one(await policy(Object.freeze({...scope})))
  check(uuid(p.verifiedPhoneId)&&scoped(p,{...scope,verifiedPhoneId:p.verifiedPhoneId})&&p.phoneVerified===true&&
    p.current===true&&p.authorized===true&&p.revisionId&&uuid(p.revisionId)&&due(p.expiresAt)&&
    p.expiresAt<=Date.now()+60000&&identity.every(k=>uuid(p[k])))
  const {revisionId,verifiedPhoneId}=p
  const channel='SMS'
  const keys=[...identity,'appSessionRef','conversationId','sender','verifiedE164','revisionId',...grantKeys,'registrationRef']
  const fingerprint=digest([channel,...keys.map(k=>p[k])])
  const g=Object.freeze({...scope,providerAccountId:p.providerAccountId,verifiedPhoneId,revisionId,channel,fingerprint,phoneVerified:true,activeLease:true,
   managerAuthorized:true,historyAllowed:true,displayBusinessLine:p.displayBusinessLine===true,expiresAt:Math.min(p.expiresAt,a.expires,s.exp*1000)})
  check(due(g.expiresAt))
  return {g,p,consented:[true,1,1n].includes(resident.smsOptIn)}
 }
 async function tenantContextId(tx,s,tenantId){
  check(uuid(tenantId))
  const companyId=s.companyId
  const tenant=await tx.tenant.findFirst({where:{id:tenantId,companyId,status:'Active'},select:{id:true,companyId:true,status:true}})
  check(tenant?.id===tenantId&&tenant.companyId===companyId&&tenant.status==='Active')
  const rows=await tx.conversation.findMany({where:{companyId,tenantId,participantType:'TENANT',status:'ACTIVE'},take:2})
  if(!rows.length)return tenantId
  const c=one(rows)
  check(uuid(c.id)&&c.companyId===companyId&&c.tenantId===tenantId&&c.status==='ACTIVE'&&
    c.participantType==='TENANT'&&!c.ownerId&&!c.staffId)
  return c.id
 }
 async function context(s,conversationId,selectedTenant){
  let base
  const inspect=fn=>property.$transaction(async tx=>{
   const {g,p,consented}=await authority(tx,s,conversationId,selectedTenant)
   check(!base||base.fingerprint===g.fingerprint,409)
   const result=await fn(tx,s,g,p,consented)
   await guarded(s);check(due(g.expiresAt),409)
   return result
  },{isolationLevel:'Serializable',maxWait:2000,timeout:5000})
  base=await inspect((_tx,_s,g)=>g)
  const {tenantId,organizationId}=base
  const route=deliveryRoute({db,manager:base})
  const tenant=tenantConversations({db,messaging,resolveManager:()=>inspect((_tx,_s,g)=>g),
   manualPolicy:(_s,q)=>inspect(async(tx,session,g,p,consented)=>{
    check(g.channel==='SMS'&&q.channel==='SMS'&&q.purpose==='TENANT_CONVERSATION'&&
      same(q,g,['sender','phoneNumberId','verifiedE164'])&&q.providerAccountId===p.providerAccountId&&
      grantKeys.every(k=>uuid(p[k]))&&typeof p.registrationRef==='string'&&p.registrationRef.length>0&&
      p.channel==='SMS'&&p.purpose===q.purpose&&p.manualMessagingAllowed===true&&p.exclusiveCompanyLine===true&&
      p.providerVerified===true&&p.platformSender===false&&p.consentCurrent===true&&p.explicitDirectOptIn===true&&
      p.suppressed===false&&p.consentActorId===g.residentUserId&&consented)
    const logs=await tx.$queryRaw`SELECT action,phoneNumber,createdAt FROM sms_consent_logs
      WHERE companyId=${g.companyId} AND tenantId=${tenantId} ORDER BY createdAt DESC LIMIT 2`
    check(logs[0]?.action==='OPT_IN'&&logs[0].phoneNumber===g.verifiedE164&&
      (logs.length===1||logs[0].createdAt>logs[1].createdAt))
    return {...q,...select(p,[...grantKeys,'registrationRef','manualMessagingAllowed','exclusiveCompanyLine',
     'providerVerified','platformSender','consentCurrent','suppressed']),expiresAt:g.expiresAt}
   }),
   resolveReply:(_s,q)=>inspect(async(_tx,_session,g,p,consented)=>{
    check(p.replyAllowed===true&&p.historyComplete===true&&p.unresolved===0&&consented&&p.suppressed===false&&
      p.consentCurrent===true&&p.explicitDirectOptIn===true&&p.consentActorId===g.residentUserId&&
      p.purpose==='TENANT_CONVERSATION'&&p.platformSender===false&&p.exclusiveCompanyLine===true&&
      p.providerVerified===true&&p.channel==='SMS'&&q.organizationId===organizationId&&
      Number.isSafeInteger(p.activeSince)&&p.activeSince<=+q.occurredAt)
    return [{...g,messageId:q.messageId,providerAccountId:p.providerAccountId,activeSince:p.activeSince,
      authorizedReply:true,activeAtReceipt:true}]
   })})
  const h=route.wrap(tenant,s,()=>tenant.verifySession(s,tenantId))
  return {h,base,inspect}
 }
 async function processAction(action,s,q,selectedTenant){
  await guarded(s)
  const paging=(action==='smsMessages'||action==='smsThreads')&&Object.hasOwn(q,'cursor')
  check(q&&Object.getPrototypeOf(q)===Object.prototype&&Object.keys(q).length===actions[action].length+Number(paging)&&
    (!paging||uuid(q.cursor))&&
    actions[action].every(k=>Object.hasOwn(q,k)&&(k==='body'?text(q.body):k==='confirm'?q.confirm==='SEND':uuid(q[k]))),400)
  const {conversationId,clientRequestId:id}=q
  const {h,base:g}=await context(s,conversationId,selectedTenant)
  const {tenantId:tid,organizationId:org}=g
  if(action==='smsThreads'||action==='smsMessages'){
   await reconcile(s,g,action==='smsMessages'?q.threadId:null)
  }
  if(action==='smsThreads')return h.threads(s,tid,{limit:50,...(q.cursor?{cursor:q.cursor}:{})})
  if(action==='smsMessages')return h.messages(s,tid,q.threadId,{limit:50,...(q.cursor?{cursor:q.cursor}:{})})
  if(action==='smsRead')return h.markRead(s,tid,q.messageId)
  const get=async()=>one(await db.$queryRaw`SELECT status,detail FROM "CommunicationReceipt"
    WHERE "organizationId"=${org}::uuid AND source='TENANT_PREVIEW_V1' AND reference=${id}`)
  const owner=digest([s.companyId,s.userId,token(s),org,conversationId,tid])
  if(action==='smsStatus'){
   const row=await get();check(row.detail.owner===owner)
   if(row.status==='PREVIEW')return {state:due(row.detail.until)?'PREVIEW':'EXPIRED'}
   try{return publicStatus(await h.operation(s,tid,id))}
   catch{return {state:'CHECK_ORIGINAL',needsReconciliation:true}}
  }
  const body=q.body.trim()
  const gate=await h.eligibility(s,tid,'SMS')
  check(gate.allowed===true&&gate.channel===g.channel&&g.channel==='SMS',409)
  const intent=digest([owner,id,g.fingerprint,gate.channel,body])
  if(action==='smsPreview'){
   const until=Math.min(Date.now()+45000,s.exp*1000)
   const detail=JSON.stringify({owner,intent,until})
   await db.$executeRaw`INSERT INTO "CommunicationReceipt" ("organizationId",source,reference,status,version,detail)
    VALUES (${org}::uuid,'TENANT_PREVIEW_V1',${id},'PREVIEW',1,${detail}::jsonb) ON CONFLICT DO NOTHING`
   const row=await get()
   check(row.status==='PREVIEW'&&row.detail.owner===owner&&row.detail.intent===intent&&due(row.detail.until),409)
   return {state:'PREVIEW',clientRequestId:id,channel:g.channel,conversationId,expiresAt:row.detail.until,
    ...(g.displayBusinessLine?{businessE164:g.sender}:{})}
  }
  check(action==='smsConfirm'&&d.executionApproved===true,503)
  await guarded(s)
  const changed=await db.$executeRaw`UPDATE "CommunicationReceipt" SET status='CLAIMED',"updatedAt"=clock_timestamp()
    WHERE "organizationId"=${org}::uuid AND source='TENANT_PREVIEW_V1' AND reference=${id}
    AND status='PREVIEW' AND detail->>'owner'=${owner} AND detail->>'intent'=${intent}
    AND (detail->>'until')::bigint>extract(epoch FROM clock_timestamp())*1000`
  check(changed===1,409)
  try{
   const r=await h.send(s,tid,{body,clientRequestId:id})
   if(r.allowed===false||r.channel!==g.channel||!r.status)throw new Hold(409)
   return publicStatus(r)
  }catch{return {state:'CHECK_ORIGINAL',needsReconciliation:true}}
 }
 const handlers=Object.fromEntries(Object.keys(actions).map(k=>[k,async({user,body},res)=>{
  res.set('Cache-Control','no-store')
  try{
   const value=await processAction(k,user,body)
   await guarded(user)
   return res.status(value.needsReconciliation?202:200).json(value)
  }catch(e){return res.status(e instanceof Hold?e.status:e?.message==='Tenant messaging unavailable'?403:503).json({code:'MESSAGING_UNAVAILABLE'})}
 }]))
 // Reconcile up to four already committed, verified business replies per private page.
 // A receipt has no account column. Its unique provider event joins the message
 // and the currently owned active sender, which both pin the same provider account.
 async function reconcile(s,g,threadId,selectedTenant){
  if(!uuid(g.providerAccountId))return
  const rows=await db.$queryRaw`/* DIRECT_INBOUND_PAGE */
    SELECT m.id FROM "Message" m
    JOIN "Conversation" c ON c.id=m."conversationId" AND c."organizationId"=m."organizationId"
     AND c.channel='SMS' AND c."remoteAddress"=m."fromAddress"
    JOIN "PhoneNumber" n ON n.id=c."phoneNumberId" AND n."organizationId"=m."organizationId"
     AND n."providerAccountId"=m."providerAccountId" AND n.provider=m.provider AND n.e164=m."toAddress"
     AND n.status='ACTIVE' AND n."smsEnabled"=true
    JOIN "WebhookReceipt" w ON w."organizationId"=m."organizationId" AND w.provider=m.provider
     AND w."eventKey"='inbound:'||m."providerMessageRef" AND w."externalRef"=m."providerMessageRef"
     AND w."eventType"='messaging.inbound' AND w.status='PROCESSED' AND w."processedAt" IS NOT NULL
    WHERE m."organizationId"=${g.organizationId}::uuid AND n.id=${g.phoneNumberId}::uuid
     AND m."providerAccountId"=${g.providerAccountId}::uuid AND m.provider='TWILIO'
     AND m.direction='INBOUND' AND m.status='RECEIVED' AND m."fromAddress"=${g.verifiedE164}
     AND m."toAddress"=${g.sender} AND (${threadId}::uuid IS NULL OR m."conversationId"=${threadId}::uuid)
     AND (m.media IS NULL OR m.media='[]'::jsonb) AND length(btrim(m.body)) BETWEEN 1 AND 1600
     AND upper(btrim(m.body)) NOT IN ('STOP','STOPALL','UNSUBSCRIBE','CANCEL','END','QUIT','REVOKE',
       'OPTOUT','HELP','INFO','START','YES','UNSTOP')
     AND NOT EXISTS (SELECT 1 FROM "CommunicationReceipt" r WHERE r."organizationId"=m."organizationId"
      AND r.source='TENANT_SMS_V1' AND r.reference=m.id::text)
    ORDER BY m."createdAt" DESC,m.id DESC LIMIT 4`
  for(const item of rows.slice(0,4)){
   await guarded(s)
   try{await associateReply(s,g.conversationId,item.id,selectedTenant)}
   catch(e){
    if(e instanceof Hold||e?.message==='Tenant messaging unavailable')continue
    throw e
   }
  }
 }
 // Existing trusted consumer only. No client chooses an inbound ID or parent operation.
 async function associateReply(s,conversationId,messageId,selectedTenant){
  check(uuid(conversationId)&&uuid(messageId))
  const {h,base:g}=await context(s,conversationId,selectedTenant)
  const m=await db.message.findFirst({where:{id:messageId,organizationId:g.organizationId,direction:'INBOUND',
    fromAddress:g.verifiedE164,toAddress:g.sender,providerAccountId:g.providerAccountId,conversation:{channel:'SMS',phoneNumberId:g.phoneNumberId}}})
  check(m&&text(m.body)&&(!m.media||Array.isArray(m.media)&&m.media.length===0))
  const gate=await h.eligibility(s,g.tenantId,'SMS')
  check(gate.allowed===true&&gate.channel==='SMS')
  const ack=await h.associateReply(s,g.tenantId,messageId)
  return {threadId:ack.conversationId,id:ack.id}
 }
 const compat=qa34({db,property,guarded,check,Hold,digest,token,uuid,text,context,tenantContextId,processAction,reconcile,
  executionApproved:()=>d.executionApproved===true})
 return Object.freeze({handlers:Object.freeze({...handlers,...compat}),associateReply})
}
