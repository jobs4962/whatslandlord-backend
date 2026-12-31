'use strict';
// Offline property adapter integration. No provider credentials, external
// requests, campaign edits, or persistent data. Run in node --test isolation.
const test=require('node:test'), assert=require('node:assert/strict')
const {DatabaseSync}=require('node:sqlite')
const {randomUUID:id,generateKeyPairSync,verify,createHash}=require('node:crypto')
const {makeVerifier,campaign}=require('../ops/wl-notice-verifier.cjs')
const {scopeHash,clear}=require('../ops/wl-notice-veto.cjs')
const {record}=require('../ops/wl-notice-confirmation.cjs')
const {allowRecurring}=require('../ops/wl-notice-recurring.cjs')
const {path,signature,version}=require('../ops/resident-care.cjs')
const {privateKey,publicKey}=generateKeyPairSync('ed25519')
process.env.WL_PROPERTY_SIGNING_KEY_B64=Buffer.from(privateKey.export({type:'pkcs8',format:'pem'})).toString('base64')
globalThis.fetch=async()=>{throw Error('Network disabled')}
const sid=(kind,c)=>kind+c.repeat(32)
const number='+12025550103',phone='+12025550102'
function fixture(t,useCase='MIXED'){
 const now=Date.now(),end=now+300000,companyId=id(),residentId=id(),tenantId=id(),leaseId=id(),unit=id(),property=id()
 const user={email:'test@example.invalid',companyId,userId:residentId,roleId:id(),roleName:'Tenant',sid:id(),isPrimary:false,exp:Math.floor(end/1000)}
 const p={companyId,assignmentId:id(),senderVersion:id(),sender:'Oak',displayName:'Oak',from:number,
  accountSid:sid('AC','a'),phoneSid:sid('PN','b'),brandSid:sid('BN','c'),serviceSid:sid('MG','d'),campaignSid:sid('CM','e'),
  usa2pSid:sid('QE','f'),campaignId:'QA44444',approvedAt:now-5000,reviewUntil:end,keywordOwner:'TWILIO',noticeScope:true,
  confirmationBody:'Oak: You opted in to recurring account, lease and invoice texts. Frequency varies. Msg & data rates may apply. Reply HELP for help or STOP to opt out.'}
 const mixed=()=>Object.assign(p,{useCase:'MIXED',eventCampaign:p.campaignSid,reviewedPurposes:['ACCOUNT_NOTIFICATION','CUSTOMER_CARE']})
 if(useCase!=='DEFAULT'&&useCase!=='ACCOUNT_NOTIFICATION')mixed()
 if(useCase!=='DEFAULT')p.useCase=useCase
 const env={TWILIO_ACCOUNT_SID:p.accountSid,TWILIO_AUTH_TOKEN:'offline',WL_NOTICE_CONFIRMATIONS_ENABLED:'true',get WL_NOTICE_PROGRAMS(){return JSON.stringify([p])}}
 const pool={account_sid:p.accountSid,service_sid:p.serviceSid,phone_number:number,sid:p.phoneSid}
 const c={account_sid:p.accountSid,messaging_service_sid:p.serviceSid,sid:p.usa2pSid,campaign_id:p.campaignId,
  brand_registration_sid:p.brandSid,campaign_status:'VERIFIED',mock:false,us_app_to_person_usecase:p.useCase||'ACCOUNT_NOTIFICATION',
  opt_out_keywords:['STOP'],help_keywords:['HELP']}
 const s={companyId,tenantId,residentId,phone,leaseId,contactVersion:id(),verifiedPhoneId:id()}
 const flags={support:false,stop:false,veto:false,delivered:true,unavailable:false}
 let message
 const actions=[],sent=[],errors=[],statuses=[]
 const sql=new DatabaseSync(':memory:')
 t.after(()=>{sql.close();assert.deepEqual(errors,[])})
 sql.function('REGEXP_REPLACE',(s,re,r)=>s.replace(new RegExp(re,'g'),r))
 sql.function('UTC_TIMESTAMP',_=>Date.now())
 function table(name,fields,values){
  sql.exec('CREATE TABLE '+name+'('+fields+')')
  if(values)sql.prepare('INSERT INTO '+name+' VALUES ('+values.map(()=>'?').join(',')+')').run(...values)
 }
 table('companies','id,status',[companyId,'Active'])
 table('users','id,email,roleId,status,companyId',[residentId,user.email,user.roleId,'Active',companyId])
 table('roles','id,name',[user.roleId,'Tenant'])
 table('tenants','id,email,phone,status,smsOptIn,companyId,unitId',[tenantId,user.email,phone,'Active',0,companyId,unit])
 table('units','id,unitNumber,status,propertyId',[unit,'Unit 7','Occupied',property])
 table('properties','id,status,companyId',[property,'Active',companyId])
 table('leases','id,tenantId,companyId,status,unitId,propertyId,startDate,endDate',[leaseId,tenantId,companyId,'Active',unit,property,now-10000,end])
 table('restore_bin','entityId,companyId')
 table('wl_property_sessions','sessionId,userId,roleId,companyId,state,expires',[user.sid,residentId,user.roleId,companyId,'ACTIVE',end])
 table('wl_sms_contacts','companyId,tenantId UNIQUE,residentId,contactVersion,phone,leaseId,senderVersion,assignmentId,sender,invalidated DEFAULT 0',
  [companyId,tenantId,residentId,s.contactVersion,phone,leaseId,p.senderVersion,p.assignmentId,p.displayName,0])
 table('wl_sms_verified_phones','companyId,tenantId,residentId,contactVersion,phone,leaseId,verifiedPhoneId,verifiedAt,validUntil,revokedAt',
  [companyId,tenantId,residentId,s.contactVersion,phone,leaseId,s.verifiedPhoneId,now-1000,end,null])
 table('sms_consent_logs','id,tenantId,companyId,action,phoneNumber,createdAt,consentSource,disclosureVersion')
 table('wl_notice_confirmations','consentId PRIMARY KEY,tenantId,companyId,scopeHash,recordedAt,updatedAt,state,messageSid UNIQUE')
 // Translate only dialect, locking and Date representation for the local test DB.
 function statement(write){return async(q,...args)=>{
  try{
   const stmt=sql.prepare((Array.isArray(q)?q.join('?'):q).replace('FOR UPDATE','').replace('ON DUPLICATE KEY UPDATE tenantId=tenantId','ON CONFLICT(tenantId) DO NOTHING'))
   args=args.map(a=>a instanceof Date?+a:a)
   if(write)return stmt.run(...args).changes
   return stmt.all(...args).map(r=>r.endDate?{...r,endDate:new Date(r.endDate)}:r)
  }catch(e){errors.push(e.message);throw e}
 }}
 const db={$transaction:async fn=>{sql.exec('BEGIN');try{const r=await fn(db);sql.exec('COMMIT');return r}catch(e){sql.exec('ROLLBACK');throw e}},
  $queryRaw:statement(false),$queryRawUnsafe:statement(false),$executeRaw:statement(true),$executeRawUnsafe:statement(true)}
 async function request(url,opt){
  try{
   const base='https://messaging.twilio.com/v1/Services/'+pool.service_sid
   if(url==='https://property.whatslandlord.com'+path){
    assert.equal(opt.method,'POST')
    assert.ok(verify(null,signature(opt.body),publicKey,Buffer.from(opt.headers.authorization.split('.').at(-1),'base64url')))
    const b=JSON.parse(opt.body),a=b.input.action
    assert.equal(b.companyId,companyId);assert.equal(b.tenantId,tenantId);assert.equal(b.residentId,residentId)
    actions.push(a)
    if(a==='BINDING')return Response.json({binding:{sender:p.displayName,senderVersion:p.senderVersion,assignmentId:p.assignmentId}})
    assert.equal(b.phone,phone)
    if(a==='READ')return Response.json({selected:flags.support,suppressed:flags.stop,revision:1,sendAllowed:false,
     reason:flags.stop?'SMS_SUPPRESSED':'CAMPAIGN_PENDING',version,token:Date.now()+'.'+'0'.repeat(64),wording:p.displayName+' fixture',
     phoneSuffix:phone.slice(-4),terms:'https://property.whatslandlord.com/sms-terms/',privacy:'https://property.whatslandlord.com/privacy-policy/'})
    assert.equal(a,'NOTICE_STATUS')
    assert.equal(b.purpose,'ACCOUNT_NOTIFICATION');assert.equal(b.from,number);assert.equal(b.phoneSid,pool.sid)
    const row=sql.prepare('SELECT consentId,recordedAt FROM wl_notice_confirmations WHERE consentId=?').get('sms-'+b.consentId)
    assert.ok(row);assert.equal(b.consentAt,row.recordedAt)
    statuses.push(b)
    flags.onStatus?.()
    return Response.json({clear:!flags.veto&&b.consentAt>(flags.after||0)},{status:flags.unavailable?503:200})
   }
   assert.equal(opt.method,'GET')
   if(url===base+'/PhoneNumbers/'+pool.sid)return Response.json(pool)
   if(url===base+'/Compliance/Usa2p')return Response.json({compliance:[c]})
   assert.equal(url,'https://api.twilio.com/2010-04-01/Accounts/'+pool.account_sid+'/Messages/'+message+'.json')
   return Response.json({sid:message,account_sid:pool.account_sid,messaging_service_sid:pool.service_sid,from:number,to:phone,
    status:flags.delivered?'delivered':'queued',direction:'outbound-api',body:p.confirmationBody})
  }catch(e){errors.push(e.message);throw e}
 }
 const verifier=makeVerifier({prisma:db,isPropertySessionActive:async u=>u.sessionId===user.sid,user,send:request,read:request,privateKey,env})
 const opt=(optedIn=true)=>record(db,{tenantId,companyId,phoneNumber:phone,optedIn,consentSource:'app_tenant_profile',
  origin:'app_tenant_profile',disclosureVersion:'v1.0'},async(body,proof)=>{sent.push({body,proof});message='SM'+id().replaceAll('-','');return {success:true,sid:message}},verifier,env)
 const recurring=()=>allowRecurring({prisma:db,companyId,tenantId,phone,leaseId,env,request})
 const check=()=>campaign(p,env,request)
 return {p,c,pool,s,flags,actions,sent,sql,opt,recurring,check,mixed,statuses}
}
test('legacy status omits both receipt fields; malformed proofs never fall back',async t=>{
 const f=fixture(t),seen=[]
 const request=async (url,opt)=>{seen.push(JSON.parse(opt.body));return Response.json({clear:true})}
 assert.ok(await clear(f.s,f.p,privateKey,request))
 assert(!Object.hasOwn(seen[0],'consentAt')&&!Object.hasOwn(seen[0],'consentId'))
 const consentId='sms-'+id(),recordedAt=Date.now()-1000
 for(const input of [null,{}, {consentId}, {recordedAt}, {consentId:id(),recordedAt},
   {consentId:'sms-not-a-uuid',recordedAt}, {consentId:'sms-AAAA1111-1111-4111-8111-111111111111',recordedAt},
   {consentId:'sms-00000000-0000-0000-0000-000000000000',recordedAt},
   ...[null,undefined,0,1,-1,NaN,Infinity,recordedAt+0.1,String(recordedAt),Math.floor(recordedAt/1000),recordedAt+60000].map(x=>({consentId,recordedAt:x}))]){
  assert.equal(await clear(f.s,f.p,privateKey,request,input),false)
 }
 assert.equal(seen.length,1)
})
test('receipt pair signed together; timestamp, ID or purpose substitution invalidates the signature',async t=>{
 const f=fixture(t),recordedAt=Date.now()-3000,consentId=id()
 const request=async (url,opt)=>{
  const b=JSON.parse(opt.body),sig=Buffer.from(opt.headers.authorization.split('.').at(-1),'base64url')
  assert.equal(b.consentId,consentId);assert.equal(b.consentAt,recordedAt);assert.equal(b.purpose,'ACCOUNT_NOTIFICATION')
  assert.deepEqual(b.input,{action:'NOTICE_STATUS'})
  assert.ok(verify(null,signature(opt.body),publicKey,sig))
  for(const override of [{consentAt:recordedAt+1},{consentId:id()},{purpose:'CUSTOMER_CARE'},{consentAt:undefined,consentId:undefined}]){
   assert(!verify(null,signature(Buffer.from(JSON.stringify({...b,...override}))),publicKey,sig))
  }
  return Response.json({clear:true})
 }
 assert.ok(await clear(f.s,f.p,privateKey,request,{consentId:'sms-'+consentId,recordedAt}))
})
test('a failed status check cannot trigger a legacy fallback',async t=>{
 const f=fixture(t),proof={consentId:'sms-'+id(),recordedAt:Date.now()}
 for(const r of [Response.json({clear:true},{status:403}),Response.json({clear:false}),Response.json({clear:'true'}),Response.json({clear:true,extra:true}),new Response('true')]){
  let count=0
  assert.equal(await clear(f.s,f.p,privateKey,async()=>{count++;return r},proof),false)
  assert.equal(count,1)
 }
})
for(const mode of ['ACCOUNT_NOTIFICATION','MIXED','LOW_VOLUME']){
 test(mode+' uses original receipt after START; only an explicit new opt-in clears the simulated veto',async t=>{
  const f=fixture(t,mode)
  await f.opt()
  assert.ok(await f.recurring())
  const original=f.statuses[0]
  for(const b of f.statuses){
   assert.equal(b.consentAt,original.consentAt);assert.equal(b.consentId,original.consentId)
  }
  f.flags.after=original.consentAt
  assert.equal(await f.recurring(),null)
  await f.opt()
  assert.equal(f.sent.length,1)
  assert.equal(await f.recurring(),null)
  assert.equal(f.statuses.at(-1).consentAt,original.consentAt)
  await new Promise(r=>setTimeout(r,5))
  await f.opt(false)
  assert.equal(await f.recurring(),null)
  await new Promise(r=>setTimeout(r,5))
  await f.opt(true)
  assert.equal(f.sent.length,2)
  assert.ok(await f.recurring())
  const updated=f.statuses.at(-1)
  assert.notEqual(updated.consentId,original.consentId)
  assert.ok(updated.consentAt>original.consentAt)
  assert.equal(f.statuses.at(-2).consentId,updated.consentId)
  assert.equal(new Set(f.statuses.map(b=>b.nonce)).size,f.statuses.length)
  assert.ok(!f.actions.includes('ENABLE'))
 })
}
test('recheck rejects receipt timestamp changed during recurring approval',async t=>{
 const f=fixture(t)
 await f.opt()
 await new Promise(r=>setTimeout(r,5))
 f.flags.onStatus=()=>f.sql.exec('UPDATE sms_consent_logs SET createdAt=createdAt+1; UPDATE wl_notice_confirmations SET recordedAt=recordedAt+1;')
 assert.equal(await f.recurring(),null)
})
for(const type of ['DEFAULT','ACCOUNT_NOTIFICATION','MIXED','LOW_VOLUME']){
 test(type+' keeps notification confirmation and recurring checks independent of support',async t=>{
  const f=fixture(t,type)
  assert.equal(await f.check(),true)
  await f.opt()
  assert.equal(f.sent.length,1)
  assert.deepEqual(f.sent[0].body,{companyId:f.s.companyId,to:phone,body:f.p.confirmationBody})
  assert.equal(f.sent[0].proof.from,number)
  assert.ok(f.actions.includes('READ'));assert.ok(f.actions.includes('NOTICE_STATUS'))
  assert.equal((await f.recurring()).from,number)
  f.flags.support=true
  assert.equal((await f.recurring()).kind,'notice')
  await f.opt()
  assert.equal(f.sent.length,1)
  await f.opt(false)
  assert.equal(await f.recurring(),null)
 })
}
test('legacy hash stays byte-compatible, explicit Mixed consent cannot reuse the old receipt',async t=>{
 const {s,p,c,opt,mixed,recurring}=fixture(t,'DEFAULT')
 const legacy=createHash('sha256').update(JSON.stringify([s.companyId,s.tenantId,s.residentId,s.contactVersion,s.leaseId,s.verifiedPhoneId,p.assignmentId,p.senderVersion,
  s.phone,p.from,p.phoneSid,p.accountSid,p.brandSid,p.serviceSid,p.campaignSid,p.usa2pSid,p.campaignId,p.sender,p.displayName,p.confirmationBody])).digest('hex')
 assert.equal(scopeHash(s,p),legacy)
 p.useCase='ACCOUNT_NOTIFICATION'
 assert.equal(scopeHash(s,p),legacy)
 await opt()
 assert.ok(await recurring())
 mixed();c.us_app_to_person_usecase='MIXED'
 assert.notEqual(scopeHash(s,p),legacy)
 assert.equal(await recurring(),null)
})
test('support alone never grants notifications, and dual opt-in does not change support',async t=>{
 const f=fixture(t)
 f.flags.support=true
 assert.equal(await f.recurring(),null)
 assert.equal(f.sent.length,0)
 await f.opt()
 assert.equal(f.sent.length,1)
 assert.ok(await f.recurring())
 assert.ok(!f.actions.some(a=>['ENABLE','DISABLE','LOOKUP'].includes(a)))
})
for(const [label,change] of Object.entries({
 'no explicit use case':f=>delete f.p.useCase,
 'no reviewed purposes':f=>delete f.p.reviewedPurposes,
 'missing notice':f=>f.p.reviewedPurposes=['CUSTOMER_CARE'],
 'missing care':f=>f.p.reviewedPurposes=['ACCOUNT_NOTIFICATION'],
 'duplicate purpose':f=>f.p.reviewedPurposes=['ACCOUNT_NOTIFICATION','ACCOUNT_NOTIFICATION'],
 'unreviewed purpose':f=>f.p.reviewedPurposes.push('MARKETING'),
 'wrong event campaign':f=>f.p.eventCampaign=sid('CM','7'),
 'missing event campaign':f=>delete f.p.eventCampaign,
 'wrong sender name':f=>f.p.displayName='Other',
 'wrong qualified line':f=>f.p.displayName='Oak (line 2222)',
 'wrong phone':f=>f.pool.phone_number='+12025550108',
 'mismatched carrier use case':f=>f.c.us_app_to_person_usecase='ACCOUNT_NOTIFICATION',
 'wrong registration':f=>f.c.sid=sid('QE','0'),
 'mismatched carrier campaign':f=>f.c.campaign_id='different',
 'wrong service':f=>f.c.messaging_service_sid=sid('MG','0'),
 'unverified campaign':f=>f.c.campaign_status='IN_PROGRESS',
 'test campaign':f=>f.c.mock=true,
 'other brand':f=>f.c.brand_registration_sid=sid('BN','0'),
 'missing STOP':f=>f.c.opt_out_keywords=[],
 'missing HELP':f=>f.c.help_keywords=[],
 'opt-out owner':f=>f.p.keywordOwner='OTHER',
 'notice scope off':f=>f.p.noticeScope=false
})){
 test('Mixed rejects '+label,async t=>{
  const f=fixture(t)
  change(f)
  assert.equal(await f.check(),false)
  await f.opt()
  assert.equal(f.sent.length,0)
  assert.equal(await f.recurring(),null)
 })
}
test('qualified line name must match the assigned number suffix',async t=>{
 const f=fixture(t)
 f.p.displayName='Oak (line 0103)'
 f.sql.exec("UPDATE wl_sms_contacts SET sender='Oak (line 0103)'")
 await f.opt()
 assert.equal(f.sent.length,1)
 assert.ok(await f.recurring())
})
for(const flag of ['stop','veto','unavailable']){
 test('Mixed blocks first notice on '+flag,async t=>{
  const f=fixture(t)
  f.flags[flag]=true
  await f.opt()
  assert.equal(f.sent.length,0)
  assert.equal(f.sql.prepare('SELECT state FROM wl_notice_confirmations').get().state,'HELD')
  f.flags[flag]=false
  await f.opt()
  assert.equal(f.sent.length,0)
  assert.equal(await f.recurring(),null)
 })
}
for(const [label,change] of Object.entries({
 'veto after confirmation':f=>f.flags.veto=true,
 'unavailable suppression service':f=>f.flags.unavailable=true,
 'delivery pending':f=>f.flags.delivered=false,
 'revoked phone':f=>f.sql.exec('UPDATE wl_sms_verified_phones SET revokedAt=1'),
 'expired lease':f=>f.sql.exec('UPDATE leases SET endDate=0'),
 'assignment changed':f=>f.p.assignmentId=id(),
 'wrong phone':f=>f.pool.phone_number='+12025550109',
 'carrier change':f=>f.c.campaign_status='FAILED',
 'review expired':f=>f.p.reviewUntil=Date.now()-1
})){
 test('Mixed blocks previously confirmed notice on '+label,async t=>{
  const f=fixture(t)
  await f.opt()
  assert.ok(await f.recurring())
  change(f)
  assert.equal(await f.recurring(),null)
 })
}
