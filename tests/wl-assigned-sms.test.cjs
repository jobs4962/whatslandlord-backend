'use strict';
// Node >=24. No network, app credentials, provider client or external test traffic.
// Exercise the actual router, guard, durable session checker, actor and auth middleware.
// Replace only express route registration, JWT decode, subscription clock, DB and remote transport.
const {test, before, beforeEach, after} = require('node:test');
const assert = require('node:assert/strict');
const {generateKeyPairSync, verify, createHash, randomUUID} = require('node:crypto');
const {registerHooks, stripTypeScriptTypes} = require('node:module');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {pathToFileURL} = require('node:url');
const base = join(__dirname, '..');
const src = pathToFileURL(join(base,'src')+'/').href;
const read = p => readFileSync(join(base,p),'utf8');
const router = new Map();
const sms = '/tenant/sms/';
const {privateKey,publicKey} = generateKeyPairSync('ed25519');
const ctx = {companyId:randomUUID(),userId:randomUUID(),sid:randomUUID(),roleId:randomUUID(),
  roleName:'Property Manager', email:'owner@example.invalid', isPrimary:true};
const tid = randomUUID(), rid = randomUUID(), thread = randomUUID(), mid = randomUUID(), reqId = randomUUID();
const number = '+12025550102';
const inputs = {eligibility:{channel:'SMS'}, threads:{limit:25},
  messages:{limit:25,conversationId:thread,cursor:randomUUID()},
  send:{body:'A private test 🇵🇰',clientRequestId:reqId},
  operation:{clientRequestId:reqId}, read:{messageId:mid}};
let token, db, manager, auth, transport, host, calls, last, collector, tenant, logs, active, owners;
const oldFetch = globalThis.fetch;
const signed = new Set();
const coded = (status,data) => new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
const sendError = (status,code) => coded(status,{code});
function independentCanonical(v) {
  if (!v || typeof v !== 'object') return JSON.stringify(v);
  return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+independentCanonical(v[k])).join(',')+'}';
}
function checkWire(url, req) {
  ++calls;
  const path = new URL(url).pathname;
  const data = JSON.parse(req.body);
  const auth = req.headers.authorization;
  assert.equal(url,'https://property.whatslandlord.com/integrations/whatslandlord/sms/'+last);
  assert.equal(req.method,'POST');
  assert.equal(req.redirect,'error');
  assert.match(auth,/^Bearer wl_sms_v1\.property-01\.[A-Za-z0-9_-]{86}$/);
  assert.equal(req.body,independentCanonical(data));
  assert.ok(verify(null,Buffer.from(['WL-SMS-1','property-01','POST',path,req.body].join('\n')),
    publicKey,Buffer.from(auth.split('.').at(-1),'base64url')));
  assert.equal(signed.has(data.nonce),false);
  signed.add(data.nonce);
  assert.ok(Math.abs(data.issuedAt-Date.now()) < 5000);
  assert.deepEqual(data,{companyId:ctx.companyId,appUserId:ctx.userId,tenantId:tid,
    phone:number,smsOptIn:collector.consent,issuedAt:data.issuedAt,nonce:data.nonce,
    ...(collector.direct ? {direct:collector.direct(data.issuedAt)} : {}),
    sessionHash:createHash('sha256').update(ctx.sid).digest('hex'),input:inputs[last]});
  collector.verified++;
  return transport(data);
}
before(async()=>{
  db = {
    user:{findUnique:async()=>manager}, company:{findUnique:async()=>({status:'Active'})},
    companyUser:{findUnique:async()=>null},
    $queryRaw:async (sql,...values)=>{
      assert.match(sql.join('?'),/FROM wl_property_sessions/);
      return !active || values[0]!==ctx.sid || values[1]!==ctx.userId || values[2]!==ctx.companyId ? [] :
        [{sessionId:ctx.sid,userId:ctx.userId,companyId:ctx.companyId,roleId:ctx.roleId}];
    },
    $transaction:async f=>f({$queryRaw:async (sql,...v)=>{
      const q=sql.join('?');
      if (q.includes('FROM tenants t JOIN users')) {
        assert.match(q,/u.companyId=t.companyId/);assert.match(q,/restore_bin/);
        return v[0]===ctx.companyId&&v[1]===tid ? tenant : [];
      }
      if (q.includes('REGEXP_REPLACE')) {
        assert.deepEqual(v,[ctx.companyId,number.slice(1),number.slice(2)]);
        return owners;
      }
      if (q.includes('FROM sms_consent_logs')) {assert.equal(v[0],tid);return logs;}
      throw Error('Unexpected SQL');
    }})
  };
  globalThis.__wlTest = {db, signIn:secret=>{if (secret!=='fixture') throw Error('Invalid');return token;},
    router:{post:(key,fn)=>router.set(key,fn)}};
  const fake = {
    'express': 'export const Request=0, Response=0, NextFunction=0, Router=()=>globalThis.__wlTest.router;',
    'config/database':'export default globalThis.__wlTest.db;',
    'config/env':'export const communicationsKeysReady=true;',
    'utils/jwt':'export const TokenPayload=0,verifyAccessToken=globalThis.__wlTest.signIn;',
    'services/auth.service':'export const computeCompanySubscriptionState=()=>({isAccessBlocked:false});'
  };
  const hooks=registerHooks({
    resolve(spec,context,next) {
      if (context.parentURL?.startsWith(src) && (spec==='express'||spec.startsWith('.'))) {
        const path=spec==='express'?spec:new URL(spec,context.parentURL).href.slice(src.length).replace(/\.js$/,'');
        if (fake[path]) return {url:'data:text/javascript,'+encodeURIComponent(fake[path]),shortCircuit:true};
        if (spec.startsWith('.') && !spec.endsWith('.cjs'))return {url:src+path+'.ts',shortCircuit:true};
      }
      return next(spec,context);
    },
    load(url,context,next) {
      if (url.startsWith(src)&&url.endsWith('.ts')) {
        const source=stripTypeScriptTypes(readFileSync(new URL(url),'utf8'),{mode:'transform'});
        return {format:'module',source:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);\n"+source,shortCircuit:true};
      }
      return next(url,context);
    }
  });
  try {
    await import(src+'routes/communications.routes.ts');
    ({authMiddleware:auth}=await import(src+'middlewares/auth.middleware.ts'));
  } finally {hooks.deregister();}
  globalThis.fetch=checkWire;
});
beforeEach(()=>{
  process.env.WL_DIRECT_TENANT_MESSAGING='enabled';process.env.WL_PROPERTY_SESSIONS='durable';
  process.env.WL_ASSIGNED_SMS='enabled';
  process.env.WL_TWO_WAY_SMS_RELEASE='approved';
  process.env.WL_PROPERTY_SIGNING_KEY_B64=Buffer.from(privateKey.export({type:'pkcs8',format:'pem'})).toString('base64');
  token={...ctx,exp:Math.floor(Date.now()/1000)+900};
  manager={id:ctx.userId,companyId:ctx.companyId,email:ctx.email,status:'Active',roleId:ctx.roleId,
    role:{name:ctx.roleName},company:{email:ctx.email,id:ctx.companyId,status:'Active'}};
  tenant=[{id:tid,residentId:rid,companyId:ctx.companyId,phone:'(202) 555-0102',smsOptIn:1}];
  owners=[{id:tid}];
  logs=[{companyId:ctx.companyId,action:'OPT_IN',phoneNumber:number,consentSource:'app_tenant_profile',createdAt:new Date()}];
  calls=0;collector={verified:0,consent:true};active=true;host=undefined;
  transport=()=>sendError(409,'NOTICES_ONLY');
});
after(()=>{globalThis.fetch=oldFetch;delete globalThis.__wlTest;});
async function invoke(action,options={}) {
  last=action;
  const req={app:{locals:{communications:host}},headers:{authorization:options.bearer||'Bearer fixture'},
    headersDistinct:{authorization:options.authHeaders||['Bearer fixture']},query:options.query||{},
    method:'POST',originalUrl:'/api/v1/communications/'+action,
    body:options.body||{tenantId:tid,input:inputs[action]},is:type=>type==='application/json'};
  const res={status(n){this.code=n;return this;},json(data){this.data=data;return this;},set(k,v){this[k]=v;}};
  let run;
  await auth(req,res,error=>{if(error)res.status(error.statusCode).json({code:error.code});
    else run=router.get(options.route||sms+action)(req,res);});
  await run;
  assert.equal(calls,collector.verified,'Wire assertions must succeed in the signed mock transport');
  return res;
}
test('production source and compiled router paths use the same module and actual schema',()=>{
  assert.match(read('src/routes/index.ts'),/router.use\('\/communications', authMiddleware, communicationsRoutes\)/);
  const config=JSON.parse(read('tsconfig.json')).compilerOptions;
  const path=read('src/routes/communications.routes.ts').match(/require\('([^']+wl-assigned-sms.cjs)'\)/)[1];
  assert.equal(join(base,config.outDir,'routes',path),join(base,config.rootDir,'routes',path));
  assert.equal(join(base,config.outDir,'routes',path),require.resolve('../ops/wl-assigned-sms.cjs'));
  const sql=read('src/utils/smsConsentHelper.ts');
  for(const field of ['smsOptIn','phoneNumber','tenantId','companyId','action','createdAt','consentSource'])
    assert.ok(sql.includes(field));
  const schema=read('prisma/schema.prisma');
  for (const table of ['tenants','companies','roles','users','restore_bin','leases','units','properties'])
    assert.ok(schema.includes('@@map("'+table+'")'));
  assert.deepEqual([...router.keys()].filter(s=>s.startsWith(sms)).map(s=>s.slice(sms.length)).sort(),Object.keys(inputs).sort());
});
test('missing bridge and missing or invalid key fail closed',async()=>{
  process.env.WL_ASSIGNED_SMS='disabled';
  assert.equal((await invoke('threads')).code,503);
  process.env.WL_ASSIGNED_SMS='enabled';
  delete process.env.WL_PROPERTY_SIGNING_KEY_B64;
  assert.equal((await invoke('threads')).code,503);
  process.env.WL_PROPERTY_SIGNING_KEY_B64='YmFk';
  assert.equal((await invoke('threads')).code,503);assert.equal(calls,0);
});
test('all six exact contracts, assigned account-only line, lease-free notice and reply history',async()=>{
  const stamp=new Date().toISOString();
  const expected={
    eligibility:{allowed:false,reason:'NOTICES_ONLY',businessNumber:'+12025550103'},
    threads:{items:[{id:thread,channel:'SMS',lastMessageAt:stamp,unread:1}]},
    messages:{items:[{id:mid,conversationId:thread,direction:'INBOUND',body:'Example',createdAt:stamp,status:'RECEIVED'}],nextCursor:null},
    read:{id:mid,read:true}, operation:{id:mid,conversationId:thread,clientRequestId:reqId,channel:'SMS',
      direction:'OUTBOUND',status:'DELIVERED',needsReconciliation:false},send:{code:'DIRECT_CONSENT_REQUIRED'}};
  for(const action of Object.keys(expected)){
    const status=action==='send'?409:200;
    transport=()=>coded(status,expected[action]);
    const response=await invoke(action);
    assert.equal(response.code,status,action);
    assert.equal(response['Cache-Control'],'no-store');
    assert.deepEqual(response.data,expected[action]);
  }
  assert.equal(calls,5);
});
test('authorization, durable session, company and actor checks precede handset input',async()=>{
  assert.equal((await invoke('send',{bearer:'Bearer wrong'})).code,401);
  assert.equal((await invoke('send',{authHeaders:['a','b']})).code,401);
  active=false;assert.equal((await invoke('messages')).code,403);active=true;
  token.isPrimary=false;assert.equal((await invoke('messages')).code,403);token.isPrimary=true;
  token.exp=1;assert.equal((await invoke('threads')).code,403);token.exp=Date.now();
  manager.company.id=randomUUID();assert.equal((await invoke('send')).code,403);assert.equal(calls,0);
});
test('forged scope, sender, cursor, destination or flags cannot cross the server boundary',async()=>{
  for(const extra of ['from','to','companyId','role','appUserId','smsOptIn','phone','sender','nonce','sessionHash',
      'direct','assignmentId','verifiedPhoneId','consentReceiptId','leaseId','residentId','validUntil']){
    assert.equal((await invoke('send',{body:{tenantId:tid,input:{...inputs.send,[extra]:number}}})).code,400);
    assert.equal((await invoke('send',{body:{tenantId:tid,input:inputs.send,[extra]:number}})).code,400);
  }
  for(const body of ['', ' ', 'x'.repeat(1601),'\u0000','\ud800'])
    assert.equal((await invoke('send',{body:{tenantId:tid,input:{clientRequestId:reqId,body}}})).code,400);
  assert.equal((await invoke('messages',{body:{tenantId:tid,input:{...inputs.messages,cursor:'invalid'}}})).code,400);
  assert.equal((await invoke('read',{query:{from:'x'}})).code,400);
  assert.equal(calls,0);
});
test('tenant access rejects foreign, ambiguous, swapped and duplicated recipients',async()=>{
  assert.equal((await invoke('messages',{body:{tenantId:randomUUID(),input:inputs.messages}})).code,403);
  tenant[0].companyId=randomUUID();assert.equal((await invoke('threads')).code,403);
  tenant[0].companyId=ctx.companyId;owners.push({id:randomUUID()});
  assert.equal((await invoke('threads')).code,403);owners.pop();
  tenant.push(tenant[0]);assert.equal((await invoke('send')).code,403);assert.equal(calls,0);
});
test('notice preference is recomputed independently of conversational authorization',async()=>{
  collector.consent=false;
  for(const fields of [{action:'OPT_OUT'},{phoneNumber:'+12025550101'},{companyId:randomUUID()},{consentSource:'legacy'}]){
    const prior=logs[0];logs=[{...prior,...fields}];
    assert.deepEqual((await invoke('send')).data,{code:'DIRECT_CONSENT_REQUIRED'});
    await invoke('eligibility');logs=[prior];
  }
  logs.push(logs[0]);assert.equal((await invoke('send')).code,409);await invoke('eligibility');logs.pop();
  tenant[0].smsOptIn=0;assert.equal((await invoke('send')).code,409);await invoke('eligibility');
  assert.equal(calls,6);
  transport=()=>coded(200,{allowed:false,reason:'SMS_OPT_IN_REQUIRED'});
  assert.equal((await invoke('eligibility')).code,200);
});
test('unavailable, mismatched, redirected or overbroad upstream data never leaks',async()=>{
  for (const [status,body] of [[200,{items:[],secret:'hidden'}],[301,{}],[401,{code:'INVALID_SIGNATURE'}],
    [200,{items:[{id:mid,conversationId:randomUUID(),direction:'INBOUND',body:'hidden',
      createdAt:new Date().toISOString(),status:'RECEIVED'}],nextCursor:null}],[200,{items:[],nextCursor:'x'.repeat(300000)}]]){
    transport=()=>coded(status,body);
    assert.deepEqual((await invoke('messages')).data,{code:'SMS_UNAVAILABLE'});
  }
});
test('no automatic send retry on ambiguous timeout, same operation ID resolves pending',async()=>{
  const f=directFixture();f.expectDirect();
  transport=()=>{throw Error('test timeout');};
  assert.equal((await f.run()).code,503);delete collector.direct;assert.equal(calls,1);
  transport=()=>coded(202,{status:'PENDING',channel:'SMS',needsReconciliation:true,clientRequestId:reqId});
  assert.equal((await invoke('operation')).code,202);assert.equal(calls,2);
});
test('rechecks the session and mapping after provider response',async()=>{
  transport=()=>{active=false;return coded(200,{items:[]});};
  assert.equal((await invoke('threads')).code,403);active=true;
  transport=()=>{tenant[0].residentId=randomUUID();return coded(200,{items:[]});};
  assert.equal((await invoke('threads')).code,403);
});
test('honors existing restrictions and preserves unrelated host methods',async()=>{
  host={checkSession:async()=>true,chatIsolationReady:async()=>false,line:async(_,res)=>res.status(200).json({ok:true})};
  assert.equal((await invoke('threads')).code,503);
  assert.deepEqual((await invoke('line',{route:'/manager/line',body:{}})).data,{ok:true});
  host.chatIsolationReady=async()=>true;host.checkSession=async()=>false;
  assert.equal((await invoke('threads')).code,403);
  process.env.WL_DIRECT_TENANT_MESSAGING='off';
  assert.equal((await invoke('threads')).code,503);assert.equal(calls,0);
});

test('policy gaps are explicit conflicts and never implicit authorizations',async()=>{
  const f=directFixture();f.expectDirect();
  for (const code of ['REGISTRATION_REQUIRED','SENDER_AUTHORIZATION_REQUIRED','SMS_SUPPRESSED','NONCE_REPLAY',
      'DIRECT_CONSENT_REQUIRED','REQUEST_CONFLICT','OPERATION_PENDING']) {
    transport=()=>sendError(409,code);
    const response=await f.run();
    assert.equal(response.code,409);
    assert.deepEqual(response.data,{code});
  }
  assert.equal(calls,7);
});

// Inject the optional server resolver directly at the property factory. Router
// tests above keep exercising the unmodified production binding with no resolver.
function directFixture() {
  const {createAssignedSmsHost} = require('../ops/wl-assigned-sms.cjs');
  const now = Date.now();
  const lease={tenantId:tid,companyId:ctx.companyId,leaseId:randomUUID(),unitId:randomUUID(),
    propertyId:randomUUID(),unitNumber:'Unit 2A',endDate:new Date(now+180000),expires:BigInt(now+200000)};
  const scope = {tenantId:tid,companyId:ctx.companyId,residentId:rid,leaseId:lease.leaseId,
    phone:number,channel:'SMS',purpose:'TENANT_CONVERSATION'};
  const receipt = {...scope,assignmentId:randomUUID(),verifiedPhoneId:randomUUID(),consentReceiptId:randomUUID(),
    verified:true,consented:true,suppressed:false,validUntil:now+160000};
  const state = {lease,leases:[lease],deleted:[],receipt,lookups:0};
  const transactions = new Set();
  const prisma = {$transaction:(f,options)=>db.$transaction(async source=>{
    assert.equal(options.isolationLevel,'RepeatableRead');
    const tx={$queryRaw:async(sql,...v)=>{
      const q=sql.join('?');
      if (q.includes('JOIN leases l')) {
        for (const clause of ["l.companyId=u.companyId AND l.status='Active'",'l.startDate<=? AND l.endDate>?',
          'un.id=t.unitId AND un.propertyId=l.propertyId',"un.status IN ('Occupied','UnderMaintenance')",
          "p.companyId=u.companyId AND p.status='Active'","s.state='ACTIVE' AND s.expires>?"])
          assert.ok(q.includes(clause),clause);
        assert.deepEqual(v,[v[0],v[0],ctx.sid,ctx.userId,ctx.roleId,+v[0],ctx.companyId,rid]);
        return state.leases;
      }
      if (q.includes('FROM restore_bin rb')) {
        assert.deepEqual(v,[lease.propertyId,ctx.companyId,lease.leaseId,lease.unitId,lease.propertyId]);
        return state.deleted;
      }
      return source.$queryRaw(sql,...v);
    }};
    transactions.add(tx);
    return f(tx);
  })};
  const adapter = createAssignedSmsHost({prisma,request:checkWire,
    isPropertySessionActive:async()=>active,assertChatAllowed:async()=>true,
    resolveDirectEvidence:async(tx,query)=>{
      assert.equal(transactions.delete(tx),true);
      assert.ok(Object.isFrozen(query));assert.deepEqual(query,scope);
      state.lookups++;
      if(state.fail) throw Error('Unavailable');
      return state.receipt;
    }});
  state.expectDirect = () => {
    collector.direct = issuedAt=>({residentId:rid,leaseId:lease.leaseId,assignmentId:receipt.assignmentId,verifiedPhoneId:receipt.verifiedPhoneId,
      consentReceiptId:receipt.consentReceiptId,validUntil:Math.min(issuedAt+90000,token.exp*1000,
        +lease.endDate,Number(lease.expires),receipt.validUntil)});
  };
  state.run = async (action='send')=>{
    last=action;
    const res={status(n){this.code=n;return this;},json(data){this.data=data;return this;}};
    await adapter['smsTenant'+action[0].toUpperCase()+action.slice(1)]({
      user:{...token,sessionId:ctx.sid},body:{tenantId:tid,input:inputs[action]}},res);
    assert.equal(calls,collector.verified);
    return res;
  };
  return state;
}
test('verified direct proof is covered by the signature and capped by every expiry',async()=>{
  const f=directFixture();f.expectDirect();
  transport=()=>coded(200,{allowed:true,channel:'SMS',businessNumber:'+12025550103'});
  const now=Date.now();
  for (const limit of [()=>{},()=>{f.receipt.validUntil=now+75000;},()=>{f.lease.endDate=new Date(now+60000);},
    ()=>{f.lease.expires=BigInt(now+45000);},()=>{token.exp=Math.floor(now/1000)+30;}]){
    limit();
    assert.equal((await f.run('eligibility')).code,200);
  }
  transport=()=>coded(200,{id:mid,conversationId:thread,clientRequestId:reqId,channel:'SMS',
    direction:'OUTBOUND',status:'QUEUED',needsReconciliation:false});
  assert.equal((await f.run()).code,200);
  assert.equal(calls,6);assert.equal(f.lookups,12);
});
test('missing, expired, removed, ambiguous or unrelated leases cannot authorize Send',async()=>{
  const f=directFixture();
  for (const rows of [[],[f.lease,f.lease],...[{endDate:new Date(0)},{expires:0n},{tenantId:randomUUID()},
    {companyId:randomUUID()},{leaseId:'bad'}].map(delta=>[{...f.lease,...delta}])]) {
    f.leases=rows;
    assert.deepEqual((await f.run()).data,{code:'DIRECT_CONSENT_REQUIRED'});
  }
  f.leases=[f.lease];
  for (const row of [{removed:f.lease.propertyId},{removed:f.lease.leaseId},{removed:f.lease.unitId},{oldNumber:'2a'}]){
    f.deleted=[row];assert.equal((await f.run()).code,409);
  }
  assert.equal(f.lookups,0);assert.equal(calls,0);
  transport=()=>coded(200,{items:[]});
  assert.equal((await f.run('threads')).code,200);
});
test('profile notification preference alone, revoked proof and suppression cannot authorize direct SMS',async()=>{
  const f=directFixture();
  const saved=f.receipt;
  for(const delta of [null,{verified:false},{consented:false},{suppressed:true},{validUntil:Date.now()-1}]){
    f.receipt=delta && {...saved,...delta};
    assert.deepEqual((await f.run()).data,{code:'DIRECT_CONSENT_REQUIRED'});
  }
  assert.equal(calls,0);
  transport=()=>coded(200,{allowed:true,channel:'SMS'});
  assert.equal((await f.run('eligibility')).code,503);
  f.receipt=saved;tenant[0].smsOptIn=0;collector.consent=false;f.expectDirect();
  assert.equal((await f.run('eligibility')).code,200);
  assert.equal(calls,2);
});
test('malformed, mismatched and unavailable trusted evidence fails before transport',async()=>{
  const f=directFixture();
  const saved=f.receipt;
  for(const delta of [{purpose:'ACCOUNT_NOTIFICATION'},{channel:'MMS'},{phone:'+12025550109'},
    {validUntil:String(saved.validUntil)},{extra:true},{assignmentId:'bad'},{verifiedPhoneId:'bad'},{consentReceiptId:'bad'},
    ...['companyId','tenantId','residentId','leaseId'].map(field=>({[field]:randomUUID()}))]){
    f.receipt={...saved,...delta};
    assert.equal((await f.run()).code,503);
  }
  f.fail=true;assert.equal((await f.run()).code,503);
  assert.equal(calls,0);
});
test('post-response recheck rejects changed direct evidence and never resends',async()=>{
  for(const change of [f=>{f.receipt=null;},f=>{f.receipt.verifiedPhoneId=randomUUID();},
    f=>{f.receipt.assignmentId=randomUUID();},f=>{f.receipt.consentReceiptId=randomUUID();},f=>{f.lease.endDate=new Date(Date.now()+20000);},
    f=>{f.leases=[];},f=>{f.receipt.suppressed=true;}]) {
    const f=directFixture();f.expectDirect();
    transport=()=>{change(f);return coded(200,{allowed:true,channel:'SMS'});};
    assert.equal((await f.run('eligibility')).code,403);
  }
  assert.equal(calls,7);
});
test('all four choices and independent withdrawals affect only the intended purpose',async()=>{
  const f=directFixture(),original=f.receipt;
  for(const [notice,care] of [[false,false],[true,false],[true,true],[false,true],[false,false]]){
    tenant[0].smsOptIn=notice;collector.consent=notice;
    f.receipt=care?original:null;
    if(care)f.expectDirect();else delete collector.direct;
    transport=d=>coded(200,d.direct?{allowed:true,channel:'SMS'}:{allowed:false,reason:'DIRECT_CONSENT_REQUIRED'});
    assert.equal((await f.run('eligibility')).data.allowed,care);
    transport=()=>coded(202,{clientRequestId:reqId,status:'PENDING',channel:'SMS',needsReconciliation:true});
    assert.equal((await f.run()).code,care?202:409);
  }
});
test('history and read receipts do not need a direct consent lookup',async()=>{
  const f=directFixture();f.fail=true;
  transport=()=>coded(200,{items:[]});
  assert.equal((await f.run('threads')).code,200);
  transport=()=>coded(200,{id:mid,read:true});
  assert.equal((await f.run('read')).code,200);
  assert.equal(f.lookups,0);
});

test('carrier hold denies sending despite verified consent and never invokes the sender',async()=>{
  delete process.env.WL_TWO_WAY_SMS_RELEASE;
  const f=directFixture(); f.expectDirect();
  assert.equal((await f.run('eligibility')).data.allowed,false);
  assert.deepEqual((await f.run()).data,{code:'NOTICES_ONLY'});
  assert.equal(f.lookups,0); assert.equal(calls,0);
});
test('missing resolver cannot grant permission even when a service allows sending',async()=>{
  transport=()=>coded(200,{allowed:true,channel:'SMS'});
  assert.equal((await invoke('eligibility')).code,503);
  assert.deepEqual((await invoke('send')).data,{code:'DIRECT_CONSENT_REQUIRED'});
  assert.equal(calls,1);
});

test('legacy host cannot take over a disabled assigned route',async()=>{
  let leaked=0;
  host={checkSession:async()=>true,chatIsolationReady:async()=>true,
    smsTenantSend:async()=>{leaked++},smsConfirm:async()=>{leaked++}};
  process.env.WL_ASSIGNED_SMS='disabled';
  assert.equal((await invoke('send')).code,503);
  assert.equal((await invoke('send',{route:'/manager/sms/confirm'})).code,410);
  assert.equal(leaked,0);
});
