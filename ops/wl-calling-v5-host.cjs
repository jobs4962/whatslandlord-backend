'use strict'
// V4 property host. Requires Node 24, MySQL 8 and an independently verified installation.
const {randomUUID,createHash,createPublicKey}=require('node:crypto')
const {signingKey}=require('./wl-assigned-sms.cjs')
const {uuid,hash}=require('./wl-comms/verified.cjs')
const {checkedStore,findTenant,outcome}=require('./wl-comms/reservations.cjs')
const {propertyVoice}=require('./calling-v5/property-voice.mjs')
const {client}=require('./calling-v5/personal-client.cjs')
const {tenantClient}=require('./calling-v5/tenant-client.cjs')
const {tenantCalls}=require('./calling-v5/tenant-calls.mjs')

const exact=(b,...fields)=>b && Object.keys(b).length===fields.length && fields.every(k=>Object.hasOwn(b,k))
const check=x=>{if(!x)throw Error('VOICE_HELD')}
const same=(r,a)=>r && r.sessionId===a.sessionId && r.userId===a.userId && r.companyId===a.companyId
const fail=(res,code,status=409)=>res.status(status).json({code})
const signer=()=>({privateKey:signingKey(),keyId:'property-01'})
function fingerprint(spki) {
  if(typeof spki!=='string'||!/^[A-Za-z0-9_-]{392}$/.test(spki))return null
  try{
    const der=Buffer.from(spki,'base64url'),k=createPublicKey({key:der,format:'der',type:'spki'})
    check(k.asymmetricKeyType==='rsa' && k.asymmetricKeyDetails.modulusLength===2048 &&
      k.asymmetricKeyDetails.publicExponent===65537n && k.export({type:'spki',format:'der'}).equals(der))
    return 'sha256:'+createHash('sha256').update(der).digest('hex')
  }catch{return null}
}
function createCallingV5Host({prisma:db,isPropertySessionActive,computeCompanySubscriptionState,
                              send=globalThis.fetch,setupFetch}) {
  // Only short-lived challenge objects stay on the worker. They hold ephemeral reply keys.
  const pending=new Map()
  const checkSession=a=>isPropertySessionActive(a)
  async function load(a){
    const [r]=await db.$queryRaw`SELECT sessionId,userId,companyId,deviceKey,installationId,phase,epochId,
      verifiedEmail,expires,deadline FROM wl_voice_login WHERE sessionId=${a.sessionId}`
    if(!r)return null
    check(same(r,a))
    return {...r,expires:Number(r.expires),deadline:Number(r.deadline)}
  }
  async function trust(a,r){
    check(a.roleName==='Property Manager' && a.isPrimary===true && a.exp*1000>Date.now() &&
      same(r,a) && await checkSession(a)===true)
    const u=await db.user.findUnique({where:{id:a.userId},include:{company:true,role:true}})
    check(u && u.status==='Active' && u.companyId===a.companyId && u.email===a.email && u.roleId===a.roleId &&
      u.role?.name===a.roleName && u.company?.status==='Active' && computeCompanySubscriptionState(u.company)?.isAccessBlocked===false)
    const member=await db.companyUser.findUnique({where:{email:u.email}})
    const owner=u.company.email.trim().toLowerCase()===r.verifiedEmail
    check((owner||member) && (!member || (member.companyId===a.companyId && member.status==='Active' &&
      (member.role===a.roleName || (owner && member.role==='Admin')))))
    const [d]=await db.$queryRaw`SELECT validUntil FROM wl_voice_devices
      WHERE sessionId=${r.sessionId} AND companyId=${r.companyId} AND userId=${r.userId}
      AND installationId=${r.installationId} AND deviceKey=${r.deviceKey} AND emailHash=${hash(u.email.trim().toLowerCase())}
      AND verifiedAt<=${Date.now()} AND validUntil>${Date.now()} AND revokedAt IS NULL`
    check(d && u.email.trim().toLowerCase()===r.verifiedEmail)
    return Number(d.validUntil)
  }
  function scope(r){
    return {companyId:r.companyId,appUserId:r.userId,installationId:r.installationId,deviceKey:r.deviceKey,
      appSessionRef:hash(r.sessionId),verifiedEmail:r.verifiedEmail,expires:r.expires,primaryManager:true,
      accountActive:true,subscriptionActive:true}
  }
  const authorize=(r,phases)=>async a=>{
    const until=await trust(a,r)
    const fresh=await load(a)
    check(fresh?.epochId===r.epochId && phases.includes(fresh.phase) && fresh.expires===r.expires &&
      fresh.deviceKey===r.deviceKey && fresh.installationId===r.installationId && fresh.verifiedEmail===r.verifiedEmail &&
      r.expires<=until && r.expires>Date.now() && a.exp*1000>Date.now())
    return {...scope(r),verifiedApp:true,deviceApproved:true,emailVerified:true,sessionActive:true}
  }
  async function release(a){
    try{
      check(uuid(a?.sessionId)&&uuid(a.userId)&&uuid(a.companyId))
      const r=await load(a)
      if(!r || r.phase==='REVOKED')return true
      // An in-flight proof may have opened a remote session. Do not acknowledge early.
      if(r.phase==='CLAIMING' && r.deadline>Date.now())return false
      pending.delete(r.epochId)
      if(r.phase!=='REVOKING'){
        const changed=await db.$executeRaw`UPDATE wl_voice_login SET phase='REVOKING',deadline=${Date.now()}
          WHERE epochId=${r.epochId} AND phase=${r.phase}`
        if(changed!==1)return false
      }
      if(!['CHALLENGE','STARTING'].includes(r.phase)){
        const now=Date.now()
        // A fresh short assertion retires the original scope even after the access token expired.
        const assertion={...scope(r),nonce:randomUUID(),issuedAt:now,expires:now+60000}
        if(await client({...signer(),assertion,publicKey:null,send}).logout()!==true)return false
      }
      return 1===await db.$executeRaw`UPDATE wl_voice_login SET phase='REVOKED' WHERE epochId=${r.epochId} AND phase='REVOKING'`
    }catch{return false}
  }
  async function begin(a,b,res){
    if(!exact(b,'action','installationId','publicKey')||!uuid(b.installationId))return fail(res,'INVALID_DEVICE_KEY',400)
    const deviceKey=fingerprint(b.publicKey)
    if(!deviceKey)return fail(res,'INVALID_DEVICE_KEY',400)
    const now=Date.now()
    for(const [k,v] of pending)if(v.until<=now)pending.delete(k)
    const r={sessionId:a.sessionId,userId:a.userId,companyId:a.companyId,installationId:b.installationId,
      deviceKey,epochId:randomUUID(),verifiedEmail:a.email.trim().toLowerCase()}
    let until
    try{until=await trust(a,r)}catch{return fail(res,'VERIFIED_DEVICE_REQUIRED',403)}
    r.expires=Math.min(until,a.exp*1000)
    check(r.expires>now+5000 && pending.size<512)
    const ready=await db.$transaction(async tx=>{
      const [login]=await tx.$queryRaw`SELECT state,expires FROM wl_property_sessions WHERE sessionId=${r.sessionId}
        AND companyId=${r.companyId} AND userId=${r.userId} AND roleId=${a.roleId} FOR UPDATE`
      check(login?.state==='ACTIVE' && Number(login.expires)>Date.now())
      const [old]=await tx.$queryRaw`SELECT phase,deadline FROM wl_voice_login WHERE sessionId=${r.sessionId} FOR UPDATE`
      if(old){
        if(!(['STARTING','CHALLENGE'].includes(old.phase)&&Number(old.deadline)<=Date.now()))return false
        await tx.$executeRaw`DELETE FROM wl_voice_login WHERE sessionId=${r.sessionId} AND phase=${old.phase}`
      }
      return 1===await tx.$executeRaw`INSERT INTO wl_voice_login
        (sessionId,companyId,userId,installationId,deviceKey,verifiedEmail,epochId,expires,phase,deadline)
        VALUES (${r.sessionId},${r.companyId},${r.userId},${r.installationId},${r.deviceKey},${r.verifiedEmail},
         ${r.epochId},${r.expires},'STARTING',${now+65000})`
    })
    if(!ready)return fail(res,'BINDING_EXISTS')
    const adapter=propertyVoice({session:a,signer:signer(),send,setupFetch,authorize:authorize(r,['STARTING','CLAIMING'])})
    const q=await adapter.begin(b.publicKey)
    check(q?.state==='PROOF_REQUIRED'&&uuid(q.operation)&&Number.isSafeInteger(q.expires)&&q.expires>Date.now() &&
      q.expires<=now+75000 && typeof q.challenge==='string' && /^[\w-]{342}$/.test(q.challenge))
    check(1===await db.$executeRaw`UPDATE wl_voice_login SET phase='CHALLENGE',deadline=${q.expires}
      WHERE epochId=${r.epochId} AND phase='STARTING'`)
    pending.set(r.epochId,{adapter,operation:q.operation,until:q.expires})
    return res.status(200).json(q)
  }
  async function setup({user:a,body:b},res){
    try{
      if(b.action==='BEGIN')return await begin(a,b,res)
      if(b.action!=='PROVE'||!exact(b,'action','operation','proof')||!uuid(b.operation)||
        typeof b.proof!=='string'||!/^[\w-]{43}$/.test(b.proof))return fail(res,'INVALID_ACTION',400)
      const r=await load(a),p=pending.get(r?.epochId)
      if(r?.phase!=='CHALLENGE'||!p||p.operation!==b.operation||p.until<=Date.now())return fail(res,'NO_ACTIVE_CHALLENGE')
      await authorize(r,['CHALLENGE'])(a)
      check(1===await db.$executeRaw`UPDATE wl_voice_login SET phase='CLAIMING',deadline=${Date.now()+90000}
        WHERE epochId=${r.epochId} AND phase='CHALLENGE' AND deadline>${Date.now()}`)
      pending.delete(r.epochId)
      try{
        const out=await p.adapter.prove(b.operation,b.proof)
        check(out.state==='APPLIED' && out.outboundReady===false)
        await authorize(r,['CLAIMING'])(a)
        check(1===await db.$executeRaw`UPDATE wl_voice_login SET phase='BOUND',deadline=expires
          WHERE epochId=${r.epochId} AND phase='CLAIMING'`)
        await authorize(r,['BOUND'])(a)
        return res.status(200).json(out)
      }catch{
        await db.$executeRaw`UPDATE wl_voice_login SET phase='REVOKING',deadline=${Date.now()}
          WHERE epochId=${r.epochId} AND phase IN ('BOUND','CLAIMING')`
        await release(a)
        return fail(res,'SETUP_FAILED')
      }
    }catch{return fail(res,'SETUP_FAILED')}
  }
  async function active(a){
    const r=await load(a)
    check(r?.phase==='BOUND')
    const auth=authorize(r,['BOUND'])
    await auth(a)
    const calls=tenantCalls({authorize:auth,findTenant:(s,id)=>findTenant(s,id,db),previews:checkedStore(db,r),
      signer:signer(),send})
    return {r,auth,calls}
  }
  async function line({user:a,body:b},res){
    const fp=fingerprint(b.publicKey)
    if(!fp || !exact(b,'publicKey','deviceKey') || fp!==b.deviceKey)return fail(res,'INVALID_DEVICE_KEY',400)
    try{
      const prior=await load(a)
      if(!prior)return fail(res,'ENROLLMENT_REQUIRED')
      if(prior.phase!=='BOUND')return fail(res,prior.phase==='REVOKED'?'LOGIN_REQUIRED':
        ['STARTING','CHALLENGE'].includes(prior.phase)&&prior.deadline<=Date.now()?'ENROLLMENT_REQUIRED':'SETUP_PENDING')
      const {r,calls,auth}=await active(a)
      check(r.deviceKey===fp)
      const answer=await calls.status(a)
      await auth(a)
      check(['REGISTERED','UNREGISTERED'].includes(answer.registration) && Number.isSafeInteger(answer.expires))
      return res.status(200).json({...answer,outboundReady:answer.outboundReady && answer.expires>Date.now()})
    }catch{return fail(res,'LINE_UNAVAILABLE')}
  }
  async function contact({user:a,body:b},res){
    try{
      const {calls,auth}=await active(a)
      const answer=await calls.preview(a,b)
      await auth(a)
      return res.status(200).json(answer)
    }catch{return fail(res,'CALL_UNAVAILABLE')}
  }
  async function confirm({user:a,body:b},res){
    try{
      const {r,calls,auth}=await active(a)
      const status=tenantClient({...signer(),send,current:async()=>({...await auth(a),authorized:true})})
      const now=await status('STATUS',randomUUID())
      check(now.registration==='REGISTERED' && now.outboundReady===true)
      r.currentBusiness=now.businessE164
      const answer=await calls.confirm(a,b)
      check(1===await db.$executeRaw`UPDATE wl_voice_call SET phase='RESERVED' WHERE operation=${b.operation}
        AND epochId=${r.epochId} AND phase='SUBMITTING'`)
      await auth(a)
      check(answer.expires>Date.now())
      return res.status(200).json(answer)
    }catch{return fail(res,'CALL_UNAVAILABLE')}
  }
  async function history({user:a,body:b},res){
    try{
      check(exact(b)||exact(b,'limit')||exact(b,'operation'))
      const limit=b.limit??25
      check(Number.isInteger(limit)&&limit>0&&limit<=100)
      const {r,calls,auth}=await active(a)
      if(Object.hasOwn(b,'operation')){
        check(uuid(b.operation))
        await outcome(db,r,b.operation,calls,a)
      }
      const rows=await db.$queryRaw`SELECT operation,contactId,userId,created,expires,phase,disposition,started,finished,seconds
        FROM wl_voice_call WHERE companyId=${a.companyId} AND userId=${a.userId} AND phase<>'PREVIEW'
        ORDER BY created DESC,operation DESC LIMIT ${limit}`
      await auth(a)
      const items=rows.map(({phase,created,expires,...item})=>({...item,contactType:'tenant',state:phase==='SUBMITTING'?'UNKNOWN':phase,
        recordedAt:new Date(Number(created)).toISOString(),expires:Number(expires)}))
      return res.status(200).json({items,total:items.length})
    }catch{return fail(res,'HISTORY_UNAVAILABLE')}
  }
  async function recover(){
    for(const [k,v] of pending)if(v.until<=Date.now())pending.delete(k)
    const rows=await db.$queryRaw`SELECT v.sessionId,v.userId,v.companyId FROM wl_voice_login v
      LEFT JOIN wl_voice_devices d ON d.sessionId=v.sessionId AND d.deviceKey=v.deviceKey AND d.installationId=v.installationId
      LEFT JOIN wl_property_sessions s ON s.sessionId=v.sessionId AND s.userId=v.userId AND s.companyId=v.companyId
      WHERE v.phase<>'REVOKED' AND (v.phase='REVOKING' OR (v.phase IN ('BOUND','CLAIMING') AND v.deadline<=${Date.now()})
        OR d.sessionId IS NULL OR d.revokedAt IS NOT NULL OR d.validUntil<=${Date.now()} OR s.state IS NULL OR s.state<>'ACTIVE')
      ORDER BY v.changed ASC LIMIT 50`
    let held=0
    for(const r of rows)if(!await release(r))held++
    await db.$executeRaw`DELETE FROM wl_voice_call WHERE phase='PREVIEW' AND expires<=${Date.now()}`
    await db.$executeRaw`UPDATE wl_voice_call SET phase='UNKNOWN' WHERE phase='SUBMITTING' AND expires<=${Date.now()-60000}`
    return {checked:rows.length,held}
  }
  return {checkSession,chatIsolationReady:async()=>true,revokeSession:release,recover,line,setup,contact,confirm,history,
    logout:async({user,body},res)=>!exact(body)?fail(res,'INVALID_ACTION',400):
      await release(user)?res.status(200).json({state:'REVOKED'}):fail(res,'REVOKING',503)}
}
module.exports={createCallingV5Host}
