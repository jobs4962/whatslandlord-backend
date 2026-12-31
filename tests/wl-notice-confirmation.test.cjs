'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {record}=require('../ops/wl-notice-confirmation.cjs');
const on={WL_NOTICE_CONFIRMATIONS_ENABLED:'true'};
const body='WhatsLandlord: You opted in to recurring account, lease and invoice texts. Frequency varies. Msg & data rates may apply. Reply HELP for help or STOP to opt out.';
const opt={tenantId:'tenant',companyId:'company',phoneNumber:'(212) 555-0123',origin:'app_tenant_profile',consentSource:'app_tenant_profile',optedIn:true,disclosureVersion:'v1.0'};
const program=JSON.stringify({companyId:'company',from:'+12125550124',accountSid:'AC'+'1'.repeat(32),noticeScope:true,keywordOwner:'TWILIO',reviewUntil:Date.now()+120000,confirmationBody:body});
const proof=x=>({...x,scopeHash:'f'.repeat(64),program,from:'+12125550124',sender:'WhatsLandlord',accountSid:'AC'+'1'.repeat(32),serviceSid:'MG'+'2'.repeat(32),campaignSid:'CM'+'3'.repeat(32),brandSid:'BN'+'4'.repeat(32),keywordOwner:'TWILIO',expires:Date.now()+30000,registration:'REGISTERED',approved:true,noticeScope:true,ownershipActive:true,phoneVerified:true,suppressed:false,confirmationBody:body});
function fixture(){
 const d=new DatabaseSync(':memory:');
 d.exec("CREATE TABLE tenants(id TEXT PRIMARY KEY,companyId TEXT,phone TEXT,smsOptIn INTEGER); INSERT INTO tenants VALUES('tenant','company','(212) 555-0123',0); CREATE TABLE sms_consent_logs(id TEXT PRIMARY KEY,companyId TEXT,tenantId TEXT,phoneNumber TEXT,action TEXT,consentSource TEXT,disclosureVersion TEXT,createdAt INTEGER); CREATE TABLE wl_notice_confirmations(consentId TEXT PRIMARY KEY,companyId TEXT,tenantId TEXT,state TEXT,scopeHash TEXT,messageSid TEXT UNIQUE,recordedAt INTEGER,updatedAt INTEGER)");
 let chain=Promise.resolve();
 const db={$queryRawUnsafe:async(s,...a)=>d.prepare(s.replace(' FOR UPDATE','')).all(...a),
  $executeRawUnsafe:async(s,...a)=>d.prepare(s).run(...a.map(x=>x instanceof Date?+x:x)).changes,
  $transaction:f=>{
   const p=chain.then(async()=>{d.exec('BEGIN IMMEDIATE');try{const x=await f(db);d.exec('COMMIT');return x}catch(e){d.exec('ROLLBACK');throw e}});
   chain=p.catch(()=>{});return p;
  }};
 const sent=[];
 const send=async(m,p)=>{sent.push([m,p]);return {success:true,sid:'SM'+sent.length.toString().padStart(32,'0')}};
 const run=(x={},verify=proof,dispatch=send,env=on)=>record(db,{...opt,...x},dispatch,verify,env);
 return {d,run,sent,states:()=>d.prepare('select state from wl_notice_confirmations order by rowid').all().map(r=>r.state)};
}
test('fresh opt-in, concurrent retries, confirmation copy, one new grant after withdrawal',async()=>{
 const f=fixture();await Promise.all([f.run(),f.run(),f.run()]);assert.deepEqual(f.states(),['ACCEPTED']);
 assert.equal(f.sent.length,1);assert.deepEqual(f.sent[0][0],{companyId:'company',to:'+12125550123',body});
 assert.equal(f.sent[0][1].from,'+12125550124');await f.run({optedIn:false});
 await new Promise(r=>setTimeout(r,6));await f.run();assert.deepEqual(f.states(),['ACCEPTED','ACCEPTED']);
});
test('signup alone is never a verified tenant session',async()=>{
 const f=fixture();await f.run({origin:'tenant_signup',consentSource:'tenant_signup'});assert.equal(f.sent.length,0);
});
test('off before activation prevents retroactive notices',async()=>{
 const f=fixture();await f.run({},proof,undefined,{});await f.run();assert.deepEqual(f.sent,[]);
});
test('manager-originated preferences never trigger this path',async()=>{
 const f=fixture();await f.run({origin:undefined});assert.deepEqual(f.sent,[]);
});
for(const [k,v] of Object.entries({sender:'Other',scopeHash:'incomplete',suppressed:true,phoneVerified:false,registration:'PENDING',approved:false,ownershipActive:false,
 noticeScope:false,companyId:'different',phone:'+12125550125',keywordOwner:'APP',confirmationBody:'Invalid',purpose:'TENANT_CONVERSATION',expires:1})){
 test('held '+k,async()=>{const f=fixture();await f.run({},x=>({...proof(x),[k]:v}));assert.deepEqual(f.states(),['HELD']);assert.deepEqual(f.sent,[])});
}
test('withdrawal during provider verification',async()=>{
 const f=fixture();await f.run({},async x=>{await f.run({optedIn:false});return proof(x)});assert.deepEqual(f.sent,[]);assert.deepEqual(f.states(),['HELD']);
});
test('timeout never auto-retries',async()=>{
 const f=fixture();let n=0;await f.run({},proof,async()=>{n++;throw Error('uncertain')});await f.run();
 assert.equal(n,1);assert.deepEqual(f.states(),['UNKNOWN']);assert.deepEqual(f.sent,[]);
});
test('wrong tenant or company and wrong contact',async()=>{
 const f=fixture();for(const p of [{tenantId:'x'},{companyId:'x'},{phoneNumber:'123'}])await assert.rejects(f.run(p));assert.deepEqual(f.sent,[]);
});
test('rollback on missing consent table',async()=>{
 const f=fixture();f.d.exec('drop table sms_consent_logs');await assert.rejects(f.run());
 assert.equal(f.d.prepare('select smsOptIn from tenants').get().smsOptIn,0);assert.deepEqual(f.sent,[]);
});
// Load the existing TypeScript HTTP method into an offline harness. Import
// dependencies and provider I/O are replaced, the sender implementation is not.
function sender(reply={}){
 const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
 const source=fs.readFileSync(path.join(__dirname,'../src/services/sms.service.ts'),'utf8');
 const js=require('node:module').stripTypeScriptTypes(source).replace(/^import .*$/gm,'').replace(/^export /gm,'');
 const ac='AC'+'1'.repeat(32),from='+12125550124';
 const env={TWILIO_ACCOUNT_SID:ac,TWILIO_AUTH_TOKEN:'dummy',TWILIO_FROM_NUMBER:'+12125550126',WL_NOTICE_PROGRAMS:'['+program+']',...on};
 const calls=[];
 const http=async(url,req)=>{calls.push([url,req]);return {ok:true,json:async()=>({sid:'SM'+'1'.repeat(32),status:'queued',from,account_sid:ac,to:'+12125550123',...reply})}};
 const service=vm.runInNewContext(js+'\nsmsService',{fetch:http,Buffer,URLSearchParams,AbortSignal,process:{env}});
 return {send:service.sendSms.bind(service),calls,env};
}
test('existing pinned transport, sandbox request body, global sender never substituted',async()=>{
 const s=sender(),f=fixture();await f.run({},proof,s.send);assert.deepEqual(f.states(),['ACCEPTED']);
 assert.equal(s.calls.length,1);const form=new URLSearchParams(s.calls[0][1].body);
 assert.deepEqual([...form],[['To','+12125550123'],['From','+12125550124'],['Body',body]]);
 assert.equal(s.calls[0][1].redirect,'error');
 const f2=fixture();s.env.WL_NOTICE_PROGRAMS='[]';await f2.run({},proof,s.send);
 assert.equal(s.calls.length,1);assert.deepEqual(f2.states(),['UNKNOWN']);
});
test('carrier response mismatched sender can never prove acceptance',async()=>{
 const s=sender({from:'+12125550125'}),f=fixture();await f.run({},proof,s.send);assert.deepEqual(f.states(),['UNKNOWN']);
 await f.run({},proof,s.send); assert.equal(s.calls.length,1);
});
test('invalid carrier message ID is held for reconciliation',async()=>{
 const s=sender({sid:'invalid'}),f=fixture();await f.run({},proof,s.send);
 assert.deepEqual(f.states(),['UNKNOWN']);await f.run({},proof,s.send);assert.equal(s.calls.length,1);
});
