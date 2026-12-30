// Internal facade hosted by directTenantMessaging. Never expose its dependencies to a client.
const fields={Eligibility:['channel'],Threads:['limit'],Messages:['conversationId','limit'],
 Send:['clientRequestId','body'],Operation:['clientRequestId'],Read:['messageId']}
const exact=(v,names)=>!!v&&Object.getPrototypeOf(v)===Object.prototype&&
 Object.keys(v).length===names.length&&names.every(k=>Object.hasOwn(v,k))
const iso=v=>new Date(v).toISOString()

export function qa34({db,property,guarded,check,Hold,digest,token,uuid,text,context,tenantContextId,
 processAction,reconcile,executionApproved}){
 async function perform(action,s,envelope){
  await guarded(s)
  check(exact(envelope,['tenantId','input'])&&uuid(envelope.tenantId),400)
  const {tenantId:tid,input:q}=envelope
  const keys=action==='Messages'&&q&&Object.hasOwn(q,'cursor')?[...fields[action],'cursor']:fields[action]
  check(exact(q,keys)&&keys.every(k=>k==='channel'?q.channel==='SMS':k==='limit'?q.limit===25:
    k==='body'?text(q.body):uuid(q[k])),400)
  const conversationId=await tenantContextId(property,s,tid)
  const {h,base:g}=await context(s,conversationId,tid)
  const {organizationId:org}=g
  const id=q.clientRequestId
  const owner=digest([s.companyId,s.userId,token(s),org,conversationId,tid])
  const known=async()=>{
   const rows=await db.$queryRaw`SELECT status,detail FROM "CommunicationReceipt"
    WHERE "organizationId"=${org}::uuid AND source='TENANT_PREVIEW_V1' AND reference=${id}`
   check(rows.length<=1&&(!rows.length||rows[0].detail.owner===owner))
   return rows[0]
  }
  const sendable=async()=>{
   if(!executionApproved())return {allowed:false,reason:'DISABLED'}
   const gate=await h.eligibility(s,tid,'SMS')
   if(gate.allowed!==true||gate.channel!=='SMS')return {allowed:false,reason:gate.reason||'UNAVAILABLE'}
   const prior=await h.threads(s,tid,{limit:2})
   if(prior.nextCursor||prior.items.length>1)return {allowed:false,reason:'SELECTION_REQUIRED'}
   const thread=prior.items[0]
   if(thread&&(thread.channel!=='SMS'||!await db.conversation.findFirst({where:{organizationId:org,id:thread.id,
      phoneNumberId:g.phoneNumberId,channel:'SMS',remoteAddress:g.verifiedE164}})))
    return {allowed:false,reason:'SELECTION_REQUIRED'}
   return {allowed:true,channel:'SMS'}
  }
  const receipt=async()=>{
   const row=await known()
   check(row?.status==='CLAIMED')
   let m
   try{m=await h.operation(s,tid,id)}
   catch{
    if(action==='Send')check(row.detail.intent===digest([owner,id,g.fingerprint,'SMS',q.body.trim()]),409)
    return {pending:true}
   }
   check(uuid(m.id)&&uuid(m.conversationId)&&m.clientRequestId===id&&m.channel==='SMS'&&m.direction==='OUTBOUND'&&
    !m.hasMedia&&typeof m.status==='string')
   if(action==='Send')check(m.body===q.body.trim(),409)
   return {id:m.id,conversationId:m.conversationId,clientRequestId:id,channel:'SMS',direction:'OUTBOUND',
    status:m.status,needsReconciliation:m.needsReconciliation===true}
  }
  if(action==='Eligibility')return sendable()
  if(action==='Operation')return receipt()
  if(action==='Send'){
   const previous=await known()
   if(previous?.status==='CLAIMED')return receipt()
   check((await sendable()).allowed===true,409)
   const request={conversationId,clientRequestId:id,body:q.body}
   try{
    await processAction('smsPreview',s,request,tid)
    // Rebind the approved selection before the one atomic consume. No public
    // caller can pass a confirmation flag, destination, sender or channel.
    check((await sendable()).allowed===true,409)
    await processAction('smsConfirm',s,{...request,confirm:'SEND'},tid)
   }catch(e){
    if(!(e instanceof Hold&&e.status===409&&(await known())?.status==='CLAIMED'))throw e
   }
   return receipt()
  }
  const viewKey=mid=>digest(['shown-sms',owner,g.leaseId,g.tenantLinkId,g.verifiedPhoneId,mid])
  if(action==='Read'){
   const ref=viewKey(q.messageId)
   const rows=await db.$queryRaw`SELECT status FROM "CommunicationReceipt"
    WHERE "organizationId"=${org}::uuid AND source='TENANT_SMS_VIEW' AND reference=${ref}`
   check(rows.length===1&&rows[0].status==='SHOWN')
   return h.markRead(s,tid,q.messageId)
  }
  await reconcile(s,g,action==='Messages'?q.conversationId:null,tid)
  if(action==='Threads'){
   const page=await h.threads(s,tid,{limit:25})
   return {items:page.items.map(t=>{
    check(uuid(t.id)&&t.channel==='SMS'&&Number.isSafeInteger(t.unread)&&t.unread>=0)
    return {id:t.id,channel:'SMS',lastMessageAt:iso(t.lastMessageAt),unread:t.unread}
   })}
  }
  const result=await h.messages(s,tid,q.conversationId,{limit:25,...(q.cursor?{cursor:q.cursor}:{})})
  check(result.nextCursor===null||uuid(result.nextCursor))
  const items=result.items.map(m=>{
   check(uuid(m.id)&&m.conversationId===q.conversationId&&['INBOUND','OUTBOUND'].includes(m.direction)&&
     typeof m.status==='string'&&typeof m.body==='string'&&!m.hasMedia)
   return {id:m.id,conversationId:m.conversationId,direction:m.direction,body:m.body,
    createdAt:iso(m.createdAt),status:m.status}
  })
  // A page authorizes a later explicit receipt. Merely reading a page does not mark anything read.
  await guarded(s)
  await db.$transaction(async tx=>{
   for(const m of items)if(m.direction==='INBOUND'){
    const ref=viewKey(m.id)
    await tx.$executeRaw`INSERT INTO "CommunicationReceipt" ("organizationId",source,reference,status,version,detail)
     VALUES (${org}::uuid,'TENANT_SMS_VIEW',${ref},'SHOWN',1,${'{}'}::jsonb) ON CONFLICT DO NOTHING`
   }
  })
  return {items,nextCursor:result.nextCursor}
 }
 return Object.fromEntries(Object.keys(fields).map(action=>['smsTenant'+action,async({user,body},res)=>{
  res.set('Cache-Control','no-store')
  try{
   const result=await perform(action,user,body)
   await guarded(user)
   if(result.pending)return res.status(202).json({status:'PENDING',needsReconciliation:true,
     clientRequestId:body.input.clientRequestId,channel:'SMS'})
   return res.status(200).json(result)
  }catch(e){
   const status=e instanceof Hold?e.status:e?.message==='Tenant messaging unavailable'?403:503
   return res.status(status).json({code:'MESSAGING_UNAVAILABLE'})
  }
 }]))
}
