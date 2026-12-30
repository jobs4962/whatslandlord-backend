// In-process only. Never bind HTTP body keys to resolveManager or manualPolicy.
// Message and WebhookReceipt remain authoritative. No outbox or provider client.
import {createHash} from 'node:crypto'
import {uuid} from '../active-resident.mjs'
const purpose='TENANT_CONVERSATION'
const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const same=(a,b,fields)=>fields.every(k=>a[k]===b?.[k])
const reject=()=>{throw Error('Tenant messaging unavailable')}
const requireOk=x=>{if(!x)reject()}
const verified=x=>typeof x==='string'&&/^\+[1-9]\d{7,14}$/.test(x)
const current=row=>Number.isSafeInteger(row?.expiresAt)&&row.expiresAt>Date.now()
const binding=['organizationId','companyId','tenantId','tenantLinkId','contactId','leaseId','verifiedPhoneId']
const actor=['communicationsUserId','sessionId']
const keyMatch=[...binding,...actor,'verifiedE164']
const authorityKeys=[...keyMatch,'phoneNumberId','sender','purpose','channel','providerAccountId']
const grantKeys=['registrationId','consentReceiptId','programId']
const scopeOf=a=>digest(['manual-thread-v1',...binding.map(k=>a[k])])
const readKey=(a,id)=>a.communicationsUserId+':'+id
const deny=reason=>({allowed:false,reason})
const only=(obj,fields)=>requireOk(obj&&Object.getPrototypeOf(obj)===Object.prototype&&Object.keys(obj).every(k=>fields.includes(k)))
function page(q){
 only(q,['limit','cursor'])
 const {limit=25,cursor=null}=q
 requireOk(Number.isInteger(limit)&&limit>=1&&limit<=100&&(cursor===null||uuid(cursor)))
 return {limit,cursor}
}
function result(rows,limit){
 return {items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1].id:null}
}
function publicMessage(m){
 return {id:m.id,conversationId:m.conversationId,clientRequestId:m.clientRequestId,direction:m.direction,
  body:m.body,createdAt:m.createdAt,status:m.status,hasMedia:Array.isArray(m.media)&&m.media.length>0,
  failure:['FAILED','UNDELIVERED'].includes(m.status)?(/^\d{1,8}$/.test(m.errorCode??'')?m.errorCode:'NOT_DELIVERED'):null,
  needsReconciliation:m.direction==='OUTBOUND'&&!m.providerMessageRef&&m.status==='QUEUED'}
}
export function tenantConversations({db,messaging,media,resolveManager,manualPolicy,resolveReply}){
 requireOk(db&&typeof messaging?.sendForTenant==='function'&&typeof resolveManager==='function')
 async function resolve(tx,session,tenantId,prior){
  requireOk(uuid(tenantId))
  const a=Object.freeze({...await resolveManager(session,tenantId)})
  requireOk(a.tenantId===tenantId&&a.managerAuthorized===true&&a.activeLease===true&&a.historyAllowed===true&&current(a)&&
   [...binding,...actor].every(k=>uuid(a[k]))&&(!prior||same(a,prior,keyMatch)))
  const {organizationId,companyId,contactId,communicationsUserId:userId,sessionId}=a
  const member=await tx.membership.findFirst({where:{organizationId,userId,role:{in:['OWNER','MANAGER']},
   organization:{status:'ACTIVE'},user:{status:'ACTIVE'}},include:{organization:true}})
  requireOk(member&&await tx.session.findFirst({where:{id:sessionId,userId,revokedAt:null,expiresAt:{gt:new Date()}}}))
  const co=await tx.whatsLandlordCompanyLink.findFirst({where:{organizationId,companyId,revokedAt:null}})
  requireOk(co&&await tx.whatsLandlordTenantLink.findFirst({where:{organizationId,id:a.tenantLinkId,
   companyLinkId:co.id,tenantId,contactId,revokedAt:null}}))
  const c=await tx.contact.findFirst({where:{id:contactId,organizationId,type:'RESIDENT'}})
  requireOk(c)
  return Object.freeze({...a,scope:scopeOf(a),userId,phone:c.phoneE164,
   access:{membershipId:member.id,role:member.role,organizationId,organization:member.organization}})
 }
 async function read(session,tid,work,prior){
  return db.$transaction(async tx=>{
   const a=await resolve(tx,session,tid,prior)
   const output=await work(tx,a)
   await resolve(tx,session,tid,a)
   return output
  })
 }
 async function eligibility(tx,a,session,channel){
  requireOk(['SMS','MMS'].includes(channel))
  const {organizationId,userId,phoneNumberId,phone}=a
  if(!verified(phone)||phone!==a.verifiedE164||a.phoneVerified!==true)return deny('VERIFY_RECIPIENT')
  if(await tx.contact.count({where:{organizationId,phoneE164:phone,type:'RESIDENT'}})!==1)return deny('AMBIGUOUS_RECIPIENT')
  if(!uuid(phoneNumberId))return deny('NO_APPROVED_LINE')
  const line=await tx.phoneNumber.findFirst({where:{organizationId,id:phoneNumberId,status:'ACTIVE',provider:'TWILIO',smsEnabled:true}})
  if(!line?.providerAccountId||!line.providerRef||!verified(line.e164)||line.e164===phone||
     line.e164==='+15163403040'||(channel==='MMS'&&!line.mmsEnabled))return deny('INELIGIBLE_LINE')
  const account=await tx.providerAccount.findFirst({where:{id:line.providerAccountId,status:'ACTIVE',
   OR:[{organizationId},{organizationId:null}],provider:{enabled:true,code:'TWILIO'}}})
  if(!account)return deny('ACCOUNT_UNAVAILABLE')
  const grant=await tx.messagingSenderAuthorization.findFirst({where:{organizationId,userId,phoneNumberId,enabled:true}})
  if(!grant)return deny('SENDER_NOT_AUTHORIZED')
  await tx.$queryRaw`SELECT set_config('pc.sms_consent_org',${organizationId},true)`
  if(await tx.smsCarrierSuppression.findFirst({where:{organizationId,recipient:phone}}))return deny('SUPPRESSED')
  const last=await tx.smsConsentEvent.findFirst({where:{organizationId,recipient:phone},orderBy:{revision:'desc'}})
  if(last&&(!last.optedIn||last.tenantLinkId!==a.tenantLinkId))return deny('CONSENT_WITHDRAWN')
  // A legacy website receipt or a 3040 notification permission never suffices.
  const q={phoneNumberId,sender:line.e164,channel,purpose,providerAccountId:line.providerAccountId}
  for(const k of keyMatch)q[k]=a[k]
  let p
  try{p=Object.freeze({...await manualPolicy(session,Object.freeze(q))})}catch{return deny('AUTHORITY_UNAVAILABLE')}
  if(!same(q,p,authorityKeys)||!current(p)||!grantKeys.every(k=>uuid(p[k]))||
     p.providerVerified!==true||p.exclusiveCompanyLine!==true||p.manualMessagingAllowed!==true||
     p.platformSender!==false||p.suppressed!==false)return deny('PROGRAM_NOT_APPROVED')
  if(p.consentCurrent!==true||(channel==='MMS'&&p.attachmentsApproved!==true))return deny('CONSENT_REQUIRED')
  const registration=await tx.messagingComplianceRegistration.findFirst({where:{
   id:p.registrationId,organizationId,provider:'TWILIO',status:'APPROVED'}})
  if(!registration?.providerRef||registration.providerRef!==p.registrationRef)return deny('REGISTRATION_REQUIRED')
  return {allowed:true,line,proof:digest([...authorityKeys,...grantKeys,'registrationRef'].map(k=>p[k]))}
 }
 async function bind(tx,a,m,originalMessageId=null){
  const reference=m.id,detail={scope:a.scope,conversationId:m.conversationId,originalMessageId}
  await tx.$executeRaw`INSERT INTO "CommunicationReceipt" ("organizationId",source,reference,version,status,detail)
    VALUES (${a.organizationId}::uuid,'TENANT_SMS_V1',${reference},1,'BOUND',${JSON.stringify(detail)}::jsonb)
    ON CONFLICT DO NOTHING`
  const [binding]=await tx.$queryRaw`SELECT detail FROM "CommunicationReceipt"
   WHERE "organizationId"=${a.organizationId}::uuid AND source='TENANT_SMS_V1' AND reference=${reference} AND status='BOUND'`
  requireOk(same(detail,binding?.detail,Object.keys(detail)))
  await owned(tx,a,m.id)
 }
 async function owned(tx,a,id){
  requireOk(uuid(id))
  const [m]=await tx.$queryRaw`SELECT m.* FROM "Message" m JOIN "CommunicationReceipt" r
    ON r."organizationId"=m."organizationId" AND r.source='TENANT_SMS_V1' AND r.reference=m.id::text
    AND r.status='BOUND' AND r.detail->>'conversationId'=m."conversationId"::text AND r.detail->>'scope'=${a.scope}
    WHERE m."organizationId"=${a.organizationId}::uuid AND m.id=${id}::uuid`
  requireOk(m)
  return m
 }
 async function send(session,tid,input){
  only(input,['clientRequestId','body','mediaId'])
  requireOk(input.body===undefined||typeof input.body==='string')
  const {clientRequestId,mediaId}=input,body=input.body?.trim(),channel=mediaId?'MMS':'SMS'
  requireOk(uuid(clientRequestId)&&(mediaId===undefined||uuid(mediaId))&&(body||mediaId)&&
   (body===undefined||(typeof body==='string'&&body.length>0&&body.length<=1600)))
  const {a,check}=await read(session,tid,async(tx,a)=>({a,check:await eligibility(tx,a,session,channel)}))
  if(!check.allowed)return check
  const msg=await messaging.sendForTenant(a.access,{userId:a.userId,sessionId:a.sessionId},
   {clientRequestId,fromPhoneNumberId:a.phoneNumberId,to:a.phone,...(body?{body}:{}),...(mediaId?{mediaIds:[mediaId]}:{})},
   async(tx,phase,line,m)=>{
    const snapshot=await resolve(tx,session,tid,a),fresh=await eligibility(tx,snapshot,session,channel)
    requireOk(fresh.allowed&&fresh.proof===check.proof&&same(fresh.line,line,['id','e164','providerAccountId','providerRef'])&&
     m.organizationId===a.organizationId&&m.sentByUserId===a.userId&&m.toAddress===a.phone&&m.fromAddress===line.e164&&
     m.providerAccountId===line.providerAccountId&&m.clientRequestId===clientRequestId)
    if(phase==='RESERVE')await bind(tx,a,m)
    else{
     const row=await owned(tx,a,m.id)
     requireOk(phase==='DISPATCH'&&row.status==='QUEUED'&&!row.providerMessageRef)
    }
    return true
   })
  return read(session,tid,async(tx,current)=>publicMessage(await owned(tx,current,msg.id)),a)
 }
 async function operation(session,tid,clientRequestId){
  requireOk(uuid(clientRequestId))
  return read(session,tid,async(tx,a)=>{
   const m=await tx.message.findFirst({where:{organizationId:a.organizationId,sentByUserId:a.userId,
    direction:'OUTBOUND',clientRequestId}})
   requireOk(m)
   return publicMessage(await owned(tx,a,m.id))
  })
 }
 async function threads(session,tid,q={}){
  const {limit,cursor}=page(q)
  return read(session,tid,async(tx,a)=>{
   const rows=await tx.$queryRaw`WITH visible AS (
    SELECT m."conversationId" AS id,c.channel,max(m."createdAt") AS "lastMessageAt",
     count(*) FILTER (WHERE m.direction='INBOUND' AND seen.reference IS NULL)::int AS unread
    FROM "Message" m JOIN "Conversation" c ON c.id=m."conversationId" AND c."organizationId"=m."organizationId"
    JOIN "CommunicationReceipt" r ON r."organizationId"=m."organizationId" AND r.source='TENANT_SMS_V1'
     AND r.status='BOUND' AND r.reference=m.id::text AND r.detail->>'scope'=${a.scope}
     AND r.detail->>'conversationId'=m."conversationId"::text
    LEFT JOIN "CommunicationReceipt" seen ON seen."organizationId"=m."organizationId" AND seen.source='TENANT_SMS_READ'
     AND seen.reference=${a.userId}||':'||m.id::text AND seen.detail->>'scope'=${a.scope}
    WHERE m."organizationId"=${a.organizationId}::uuid AND c.channel='SMS' GROUP BY m."conversationId",c.channel)
    SELECT * FROM visible WHERE ${cursor}::uuid IS NULL OR ("lastMessageAt",id)
    <=(SELECT "lastMessageAt",id FROM visible WHERE id=${cursor}::uuid)
    ORDER BY "lastMessageAt" DESC,id DESC LIMIT ${limit+2}`
   if(cursor)requireOk(rows.shift()?.id===cursor)
   return result(rows,limit)
  })
 }
 async function messages(session,tid,conversationId,q={}){
  requireOk(uuid(conversationId))
  const {limit,cursor}=page(q)
  return read(session,tid,async(tx,a)=>{
   const rows=await tx.$queryRaw`WITH visible AS (
    SELECT m.*,seen."updatedAt" AS "readAt" FROM "Message" m JOIN "CommunicationReceipt" r
     ON r."organizationId"=m."organizationId" AND r.source='TENANT_SMS_V1' AND r.status='BOUND'
     AND r.reference=m.id::text AND r.detail->>'scope'=${a.scope} AND r.detail->>'conversationId'=m."conversationId"::text
    LEFT JOIN "CommunicationReceipt" seen ON seen."organizationId"=m."organizationId" AND seen.source='TENANT_SMS_READ'
     AND seen.reference=${a.userId}||':'||m.id::text AND seen.detail->>'scope'=${a.scope}
    WHERE m."organizationId"=${a.organizationId}::uuid AND m."conversationId"=${conversationId}::uuid
      AND EXISTS (SELECT 1 FROM "Conversation" c WHERE c.id=m."conversationId" AND c."organizationId"=m."organizationId" AND c.channel='SMS'))
    SELECT * FROM visible WHERE ${cursor}::uuid IS NULL OR ("createdAt",id)
    <=(SELECT "createdAt",id FROM visible WHERE id=${cursor}::uuid)
    ORDER BY "createdAt" DESC,id DESC LIMIT ${limit+2}`
   requireOk(rows.length)
   if(cursor)requireOk(rows.shift()?.id===cursor)
   return result(rows.map(m=>({...publicMessage(m),readAt:m.readAt})),limit)
  })
 }
 async function markRead(session,tid,id){
  return read(session,tid,async(tx,a)=>{
   const m=await owned(tx,a,id)
   requireOk(m.direction==='INBOUND'&&await tx.conversation.findFirst({where:{id:m.conversationId,organizationId:a.organizationId,channel:'SMS'}}))
   await tx.$executeRaw`INSERT INTO "CommunicationReceipt" ("organizationId",source,reference,version,status,detail)
    VALUES (${a.organizationId}::uuid,'TENANT_SMS_READ',${readKey(a,id)},1,'READ',${JSON.stringify({scope:a.scope})}::jsonb)
    ON CONFLICT DO NOTHING`
   return {id,read:true}
  })
 }
 // Existing inbound receiver invokes this after its verified webhook transaction.
 // Every candidate must resolve to this same verified scope and thread. No recency heuristic.
 async function associateReply(session,tid,id){
  return read(session,tid,async(tx,a)=>{
   requireOk(uuid(id))
   const m=await tx.message.findFirst({where:{id,organizationId:a.organizationId,provider:'TWILIO',
    status:'RECEIVED',direction:'INBOUND',fromAddress:a.phone}})
   // Carrier commands must not be attributed to an individual tenant.
   requireOk(!/^(STOP|STOPALL|END|UNSUBSCRIBE|QUIT|CANCEL|REVOKE|OPTOUT|HELP|INFO|START|YES|UNSTOP)$/i.test(m?.body?.trim()))
   requireOk(m?.providerMessageRef&&m.providerAccountId&&m.toAddress!=='+15163403040'&&a.phoneVerified===true&&
    verified(a.phone)&&a.phone===a.verifiedE164)
   requireOk(await tx.webhookReceipt.findFirst({where:{organizationId:a.organizationId,provider:'TWILIO',status:'PROCESSED',processedAt:{not:null},
    eventType:'messaging.inbound',externalRef:m.providerMessageRef,eventKey:'inbound:'+m.providerMessageRef}}))
   const matches=await resolveReply(session,Object.freeze({organizationId:a.organizationId,messageId:id,occurredAt:m.createdAt}))
   requireOk(Array.isArray(matches)&&matches.length===1)
   const p=matches[0]
   requireOk(same(a,p,binding)&&p.messageId===id&&current(p)&&p.authorizedReply===true&&p.activeAtReceipt===true)
   requireOk(p.providerAccountId===m.providerAccountId&&p.sender===m.toAddress&&p.verifiedE164===m.fromAddress)
   const [history]=await tx.$queryRaw`/* DIRECT_REPLY_SCOPE */
     SELECT count(*)::int AS total, min(o.id::text) AS anchor,
       count(*) FILTER (WHERE o."organizationId"=${a.organizationId}::uuid
        AND o."providerAccountId"=${m.providerAccountId}::uuid
        AND o."conversationId"=${m.conversationId}::uuid AND c.channel='SMS'
        AND c."phoneNumberId"=${a.phoneNumberId}::uuid AND c."remoteAddress"=${m.fromAddress}
        AND o."providerMessageRef" IS NOT NULL AND o.status NOT IN ('FAILED','UNDELIVERED')
        AND o."createdAt">=${new Date(p.activeSince)}
        AND binding.detail->>'scope'=${a.scope} AND binding.detail->>'conversationId'=o."conversationId"::text
        AND claim.status='CLAIMED')::int AS eligible
     FROM "Message" o
     LEFT JOIN "Conversation" c ON c.id=o."conversationId" AND c."organizationId"=o."organizationId"
     LEFT JOIN "CommunicationReceipt" binding ON binding."organizationId"=o."organizationId"
       AND binding.source='TENANT_SMS_V1' AND binding.reference=o.id::text AND binding.status='BOUND'
     LEFT JOIN "CommunicationReceipt" claim ON claim."organizationId"=o."organizationId"
       AND claim.source='TENANT_PREVIEW_V1' AND claim.reference=o."clientRequestId"::text
     WHERE o.provider='TWILIO' AND o.direction='OUTBOUND' AND o."fromAddress"=${m.toAddress}
       AND o."toAddress"=${m.fromAddress} AND o."createdAt"<=${m.createdAt}`
   requireOk(history?.total>0&&history.total===history.eligible)
   // When a whole thread is proven, no one message is asserted to be the parent.
   await bind(tx,a,m,history.total===1?history.anchor:null)
   return {id,conversationId:m.conversationId}
  })
 }
 async function attachments(session,tid,id){
  const a=await read(session,tid,async(tx,a)=>{await owned(tx,a,id);return a})
  const data=await media.forMessage(a.organizationId,id)
  return read(session,tid,async(tx,current)=>{await owned(tx,current,id);return data},a)
 }
 async function download(session,tid,id,mediaId){
  requireOk(uuid(mediaId))
  const verify=async(tx,a)=>{
   const m=await owned(tx,a,id)
   requireOk(Array.isArray(m.media)&&m.media.some(x=>x?.mediaId===mediaId))
   return a
  }
  const a=await read(session,tid,verify)
  const data=await media.download(a.organizationId,a.userId,mediaId)
  await read(session,tid,verify,a)
  return data
 }
 return Object.freeze({send,threads,messages,operation,markRead,associateReply,attachments,download,
  verifySession:(session,tid)=>read(session,tid,()=>true),
  eligibility:(session,tid,channel='SMS')=>read(session,tid,async(tx,a)=>{
   const c=await eligibility(tx,a,session,channel)
   return c.allowed?{allowed:true,phoneNumberId:a.phoneNumberId}:c
  })})
}
