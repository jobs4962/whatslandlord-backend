'use strict';
// Offline property adapter integration. No provider credentials, external
// requests, campaign edits, or persistent data. Run in node --test isolation.
const test=require('node:test'), assert=require('node:assert/strict')
const {DatabaseSync}=require('node:sqlite')
const {randomUUID:id,generateKeyPairSync,verify}=require('node:crypto')
const {residentRelay,managerEvidence}=require('../ops/wl-sms-contacts.cjs')
const {createAssignedSmsHost}=require('../ops/wl-assigned-sms.cjs')
const {path,signature,version}=require('../ops/resident-care.cjs')
const {privateKey,publicKey}=generateKeyPairSync('ed25519')
// Exercise the approved path only against this suite’s in-memory test doubles.
process.env.WL_TWO_WAY_SMS_RELEASE="approved"
process.env.WL_PROPERTY_SIGNING_KEY_B64=Buffer.from(privateKey.export({type:'pkcs8',format:'pem'})).toString('base64')
globalThis.fetch=async()=>{throw Error('Network disabled')}
const phone='+12025550102'
const day=86400000
function fixture(t){
 const now=Math.floor(Date.now()/1000)*1000,end=now+7200000,companyId=id(),residentId=id(),tenantId=id(),leaseId=id(),unit=id(),property=id()
 const user={email:'test@example.invalid',companyId,userId:residentId,roleId:id(),roleName:'Tenant',sid:id(),isPrimary:false,exp:now/1000+349}
 const manager={email:'manager@example.invalid',companyId,userId:id(),roleId:id(),roleName:'Property Manager',sessionId:id(),isPrimary:true,exp:now/1000+240}
 const p={assignmentId:id(),senderVersion:id(),displayName:'Example Apartments'}
 const s={companyId,tenantId,residentId,phone,leaseId,contactVersion:id(),verifiedPhoneId:id()}
 const errors=[],events=[],flags={},receipt=id()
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
 table('wl_property_sessions','sessionId,userId,roleId,companyId,state,expires',[user.sid,residentId,user.roleId,companyId,'ACTIVE',now+600000])
 table('wl_sms_contacts','companyId,tenantId UNIQUE,residentId,contactVersion,phone,leaseId,senderVersion,assignmentId,sender,invalidated DEFAULT 0',
  [companyId,tenantId,residentId,s.contactVersion,phone,leaseId,p.senderVersion,p.assignmentId,p.displayName,0])
 table('wl_sms_verified_phones','companyId,tenantId,residentId,contactVersion,phone,leaseId,verifiedPhoneId,verifiedAt,validUntil,revokedAt',
  [companyId,tenantId,residentId,s.contactVersion,phone,leaseId,s.verifiedPhoneId,now-1000,now+3277000,null])
 table('sms_consent_logs','id,tenantId,companyId,action,phoneNumber,createdAt,consentSource,disclosureVersion')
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
 const run=(statement,...params)=>sql.prepare(statement).run(...params)
 run('INSERT INTO users VALUES (?,?,?,?,?)',manager.userId,manager.email,manager.roleId,'Active',companyId)
 run('INSERT INTO roles VALUES (?,?)',manager.roleId,manager.roleName)
 run('INSERT INTO wl_property_sessions VALUES (?,?,?,?,?,?)',manager.sessionId,manager.userId,manager.roleId,companyId,'ACTIVE',now+600000)
 async function isPropertySessionActive(a,role='Property Manager'){
  const row=sql.prepare("SELECT 1 FROM wl_property_sessions s JOIN users u ON s.userId=u.id JOIN roles r ON r.id=u.roleId WHERE s.companyId=u.companyId AND s.roleId=u.roleId AND r.name=? AND s.sessionId=? AND s.roleId=? AND s.userId=? AND s.companyId=? AND s.state='ACTIVE' AND s.expires>? AND u.status='Active'").get(role,a.sessionId,a.roleId,a.userId,a.companyId,Date.now())
  return !!row
 }
 const origin='https://property.whatslandlord.com'
 async function request(url,opt){
  try{
   const route=new URL(url).pathname,care=route===path
   assert.equal(url,origin+route)
   assert.equal(opt.method,'POST')
   const raw=care?signature(opt.body):Buffer.from('WL-SMS-1\nproperty-01\nPOST\n'+route+'\n'+opt.body)
   assert.ok(verify(null,raw,publicKey,Buffer.from(opt.headers.authorization.split('.').at(-1),'base64url')))
   const b=JSON.parse(opt.body),action=care?b.input.action:route.split('/').at(-1)
   events.push({...b,action})
   assert.equal(b.companyId,companyId);assert.equal(b.tenantId,tenantId)
   if(!care){
    assert.equal(route,'/integrations/whatslandlord/sms/'+action)
    assert.equal(b.appUserId,manager.userId)
    if(action==='send')return Response.json({code:'NOTICES_ONLY'},{status:409})
    assert.equal(action,'eligibility')
    return Response.json({allowed:false,reason:'NOTICES_ONLY'})
   }
   assert.equal(b.residentId,residentId)
   if(action==='BINDING'){
    if(flags.onBind)flags.onBind()
    return Response.json({binding:flags.unbound?null:{assignmentId:p.assignmentId,sender:p.displayName,senderVersion:p.senderVersion}})
   }
   if(action==='LOOKUP'){
    const evidence={verifiedPhoneId:b.verification.verifiedPhoneId,consentReceiptId:receipt,
      validUntil:flags.lookupUntil??b.verification.validUntil}
    if(flags.onLookup)flags.onLookup()
    return Response.json({evidence:flags.noReceipt?null:evidence})
   }
   assert.equal(b.role,'Tenant')
   return Response.json({selected:action==='ENABLE',suppressed:false,revision:1,sendAllowed:false,
    reason:'CAMPAIGN_PENDING',version,token:Date.now()+'.'+'0'.repeat(64),wording:p.displayName+' fixture',
    phoneSuffix:b.phone.slice(-4),terms:origin+'/sms-terms/',privacy:origin+'/privacy-policy/'})
  }catch(e){errors.push(e.message);throw e}
 }
 const resident=residentRelay({prisma:db,isPropertySessionActive,send:request})
 const host=createAssignedSmsHost({prisma:db,isPropertySessionActive,assertChatAllowed:async(a,b)=>
  a.companyId===b.companyId&&a.roleName==='MANAGER'&&b.roleName==='TENANT',
  resolveDirectEvidence:managerEvidence({send:request}),request})
 const read=()=>resident(user,{action:'READ'})
 const enable=display=>resident(user,{action:'ENABLE',operation:id(),expected:display.revision,version,token:display.token})
 const disable=()=>resident(user,{action:'DISABLE',operation:id()})
 const query=(send=false)=>host[send?'smsTenantSend':'smsTenantEligibility']({user:manager,body:{tenantId,
  input:send?{clientRequestId:id(),body:'Offline example only'}:{channel:'SMS'}}},{status:status=>({json:body=>({status,body})})})
 const calls=action=>events.filter(e=>e.action===action)
 return {now,user,manager,run,sql,p,s,flags,events,read,enable,disable,query,calls,receipt,resident}
}
async function display(f){
 const r=await f.read()
 assert.equal(r.status,200)
 assert.equal(r.body.sendAllowed,false)
 return r.body
}

test('signed grant outlasts the short JWT and session, never the verified phone',async t=>{
 const f=fixture(t)
 const shown=await display(f)
 const enabled=await f.enable(shown)
 assert.equal(enabled.status,200)
 assert.equal(enabled.body.sendAllowed,false)
 for(const name of ['READ','ENABLE']){
  assert.equal(f.calls(name).length,1)
  const msg=f.calls(name)[0]
  assert.deepEqual(msg.verification,{leaseId:f.s.leaseId,verifiedPhoneId:f.s.verifiedPhoneId,validUntil:f.now+3277000})
  assert.ok(msg.verification.validUntil>f.user.exp*1000)
  assert.ok(msg.verification.validUntil>f.now+600000)
 }
 assert.equal(f.sql.prepare('SELECT validUntil FROM wl_sms_verified_phones').get().validUntil,f.now+3277000)
 assert.equal(f.sql.prepare('SELECT smsOptIn FROM tenants').get().smsOptIn,0)
})
test('active lease expiry is an absolute limit even for a longer phone proof',async t=>{
 const f=fixture(t)
 f.run('UPDATE leases SET endDate=?',f.now+1150000)
 assert.equal((await f.enable(await display(f))).status,200)
 assert.equal(f.calls('ENABLE')[0].verification.validUntil,f.now+1150000)
})
test('ninety day cap for a longer verified phone and lease',async t=>{
 const f=fixture(t)
 f.run('UPDATE leases SET endDate=?',f.now+120*day)
 f.run('UPDATE wl_sms_verified_phones SET validUntil=?',f.now+100*day)
 const before=Date.now()
 assert.equal((await f.enable(await display(f))).status,200)
 const msg=f.calls('ENABLE')[0]
 assert.ok(msg.verification.validUntil>=before+90*day&&msg.verification.validUntil<=msg.issuedAt+90*day)
})
test('server still signs explicit withdrawal after lease and phone expire',async t=>{
 const f=fixture(t)
 f.run('UPDATE leases SET endDate=?',f.now-1)
 f.run('UPDATE wl_sms_verified_phones SET revokedAt=?',f.now-1)
 assert.equal((await f.disable()).status,200)
 assert.equal(f.calls('DISABLE')[0].verification,undefined)
})
test('mobile cannot override verification expiry',async t=>{
 const f=fixture(t)
 const r=await f.resident(f.user,{action:'READ',validUntil:f.now+365*day})
 assert.equal(r.status,400)
 assert.equal(f.events.length,0)
})

const invalid=[
 ['expired JWT',f=>f.user.exp=f.now/1000],
 ['missing session id',f=>delete f.user.sid],
 ['detached session',f=>f.user.sid=f.manager.sessionId],
 ['missing durable session',f=>f.run('DELETE FROM wl_property_sessions WHERE sessionId=?',f.user.sid)],
 ['wrong role on session',f=>f.run('UPDATE wl_property_sessions SET roleId=? WHERE sessionId=?',f.manager.roleId,f.user.sid)],
 ['wrong company on session',f=>f.run('UPDATE wl_property_sessions SET companyId=? WHERE sessionId=?',id(),f.user.sid)],
 ['revoked session',f=>f.run("UPDATE wl_property_sessions SET state='REVOKED'")],
 ['expired durable session',f=>f.run('UPDATE wl_property_sessions SET expires=?',f.now-1)],
 ['session revoked during binding',f=>f.flags.onBind=()=>f.run("UPDATE wl_property_sessions SET state='REVOKED'")],
 ['expired lease',f=>f.run('UPDATE leases SET endDate=?',f.now-1)],
 ['inactive lease',f=>f.run("UPDATE leases SET status='Closed'")],
 ['future lease',f=>f.run('UPDATE leases SET startDate=?',f.now+150000)],
 ['missing lease',f=>f.run('DELETE FROM leases')],
 ['soft-deleted lease',f=>f.run('INSERT INTO restore_bin VALUES (?,?)',f.s.leaseId,f.s.companyId)],
 ['cancelled property',f=>f.run("UPDATE properties SET status='Closed'")],
 ['unit reassigned',f=>f.run('UPDATE tenants SET unitId=?',id())],
 ['rotated lease',f=>f.run('UPDATE leases SET id=?',id())],
 ['rotated contact',f=>f.run('UPDATE wl_sms_contacts SET contactVersion=?',id())],
 ['stale contact',f=>f.run('UPDATE wl_sms_contacts SET invalidated=1')],
 ['changed phone',f=>f.run('UPDATE tenants SET phone=?','+12025550103')],
 ['expired proof',f=>f.run('UPDATE wl_sms_verified_phones SET validUntil=?',f.now-1)],
 ['revoked proof',f=>f.run('UPDATE wl_sms_verified_phones SET revokedAt=?',f.now-1)],
 ['future-dated proof',f=>f.run('UPDATE wl_sms_verified_phones SET verifiedAt=?',f.now+5000)],
 ['missing proof',f=>f.run('DELETE FROM wl_sms_verified_phones')],
 ['rotated assignment',f=>f.p.assignmentId=id()],
 ['rotated sender',f=>f.p.senderVersion=id()],
 ['missing assignment',f=>f.flags.unbound=true],
 ['withdrawn tenant access',f=>f.run("UPDATE users SET status='Inactive' WHERE id=?",f.user.userId)]
]
for(const [name,invalidate] of invalid){
 test('resident rejects '+name+' between display and save',async t=>{
  const f=fixture(t),shown=await display(f)
  invalidate(f)
  const r=await f.enable(shown)
  assert.equal(r.status,403)
  assert.equal(f.calls('ENABLE').length,0)
 })
}

for(const send of [false,true]){
 test('signed manager '+(send?'dispatch':'eligibility')+' retains JWT and 90 second limits',async t=>{
  const f=fixture(t)
  const r=await f.query(send)
  assert.equal(r.status,send?409:200)
  const lookups=f.calls('LOOKUP')
  assert.equal(lookups.length,2)
  for(const lookup of lookups){
   assert.equal(lookup.role,'Property Manager')
   assert.equal(lookup.verification.validUntil,f.manager.exp*1000)
  }
  const msg=f.calls(send?'send':'eligibility')[0]
  assert.equal(msg.direct.validUntil,msg.issuedAt+90000)
  assert.equal(msg.direct.consentReceiptId,f.receipt)
  assert.equal(msg.smsOptIn,false)
 })
}
for(const [name,set] of [
 ['durable session',(f,until)=>f.run('UPDATE wl_property_sessions SET expires=? WHERE sessionId=?',until,f.manager.sessionId)],
 ['access token',(f,until)=>f.manager.exp=until/1000],
 ['lease',(f,until)=>f.run('UPDATE leases SET endDate=?',until)],
 ['phone',(f,until)=>f.run('UPDATE wl_sms_verified_phones SET validUntil=?',until)],
 ['signed receipt',(f,until)=>f.flags.lookupUntil=until]
]){
 test('manager dispatch respects shorter '+name,async t=>{
  const f=fixture(t),until=f.now+45000
  set(f,until)
  assert.equal((await f.query(true)).status,409)
  assert.equal(f.calls('send')[0].direct.validUntil,until)
  if(name!=='signed receipt')assert.equal(f.calls('LOOKUP')[0].verification.validUntil,until)
 })
}
for(const [name,invalidate,status] of [
 ['wrong company',f=>f.manager.companyId=id(),403],
 ['expired token',f=>f.manager.exp=f.now/1000,403],
 ['missing session',f=>delete f.manager.sessionId,403],
 ['revoked session',f=>f.run("UPDATE wl_property_sessions SET state='REVOKED'"),403],
 ['revoked session during LOOKUP',f=>f.flags.onLookup=()=>f.run("UPDATE wl_property_sessions SET state='REVOKED'"),403],
 ['rotated contact',f=>f.run('UPDATE wl_sms_contacts SET contactVersion=?',id()),409],
 ['revoked phone proof',f=>f.run('UPDATE wl_sms_verified_phones SET revokedAt=?',f.now-1),409],
 ['missing consent receipt',f=>f.flags.noReceipt=true,409],
 ['expired receipt',f=>f.flags.lookupUntil=f.now-1,503],
 ['overlong receipt',f=>f.flags.lookupUntil=f.manager.exp*1000+1,503]
]){
 test('manager cannot dispatch with '+name,async t=>{
  const f=fixture(t)
  invalidate(f)
  assert.equal((await f.query(true)).status,status)
  assert.equal(f.calls('send').length,0)
 })
}
