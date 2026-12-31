'use strict';
// Offline. Real TypeScript login, refresh, role checks, router mount and property binding.
// JWT, bcrypt, Prisma rows, Express registration and external HTTP remain synthetic.
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {registerHooks,stripTypeScriptTypes}=require('node:module');
const {join}=require('node:path');
const {readFileSync}=require('node:fs');
const {pathToFileURL}=require('node:url');
const {randomUUID:id,generateKeyPairSync,verify}=require('node:crypto');
const {residentCare,lookupCare,bindingCare,signature,path,version}=require('../ops/resident-care.cjs');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const originalFetch=globalThis.fetch;
const contact={role:'Tenant',sessionActive:true,residentActive:true,authorized:true,companyId:id(),tenantId:id(),
  residentId:id(),contactVersion:id(),senderVersion:id(),assignmentId:id(),phone:'+12025550104',sender:'Fixture Homes',sessionHash:'d'.repeat(64),
  source:'app_tenant_profile',phoneVerified:true,verification:{leaseId:id(),verifiedPhoneId:id(),validUntil:Date.now()+60000}};
const response=()=>({selected:false,suppressed:false,sendAllowed:false,reason:'CAMPAIGN_PENDING',revision:1,version,
  token:Date.now()+'.'+'b'.repeat(64),wording:'I agree to receive two-way SMS from Fixture Homes',phoneSuffix:'0104',
  terms:'https://property.whatslandlord.com/sms-terms/',privacy:'https://property.whatslandlord.com/privacy-policy/'});
const wire=(opts,url)=>{
 assert.equal(url,'https://property.whatslandlord.com'+path);
 assert.equal(opts.method,'POST');assert.equal(opts.redirect,'error');assert.equal(opts.cache,'no-store');
 const auth=opts.headers.authorization;
 assert.match(auth,/^Bearer wl_care_v1\.property-01\.[\w-]{86}$/);
 assert.ok(verify(null,signature(opts.body),publicKey,Buffer.from(auth.split('.').at(-1),'base64url')));
 return JSON.parse(opts.body);
};
test('tenant calls are signed, server scoped and withdrawal needs no current proof',async()=>{
 const seen=[];
 const request=residentCare({privateKey,resolve:async()=>contact,send:async(url,opts)=>{
   const d=wire(opts,url);seen.push(d);
   return Response.json({...response(),selected:d.input.action==='ENABLE'});
 }});
 const shown=(await request({}, {action:'READ'})).body;
 const input={action:'ENABLE',operation:id(),token:shown.token,expected:shown.revision,version};
 assert.equal((await request({},input)).body.selected,true);
 assert.equal((await request({}, {action:'DISABLE',operation:id()})).body.selected,false);
 assert.deepEqual(seen[0].verification,contact.verification);
 assert.deepEqual(seen[1].verification,contact.verification);
 for (const d of seen.slice(0,2)){assert.equal(d.assignmentId,contact.assignmentId);assert.equal(d.senderVersion,contact.senderVersion);}
 assert.equal(seen[2].assignmentId,undefined);assert.equal(seen[2].senderVersion,undefined);
 assert.equal(seen[2].verification,undefined);assert.equal(seen[2].phoneVerified,false);
 assert.equal(new Set(seen.map(x=>x.nonce)).size,3);
 for(const d of seen){assert.equal(d.role,'Tenant');assert.equal(d.residentId,contact.residentId);}
});
test('scope, role, verification and display challenge cannot be supplied by mobile',async()=>{
 const request=residentCare({privateKey,resolve:async s=>s,send:async()=>assert.fail()});
 for(const extra of ['assignmentId','senderVersion','managerId','tenantId','phone','companyId','verification','phoneVerified','sender','leaseId']){
   assert.equal((await request(contact,{action:'READ',[extra]:true})).status,400);
 }
 assert.equal((await request(contact,{action:'LOOKUP'})).status,400);
 assert.equal((await request(contact,{action:'BINDING'})).status,400);
 assert.equal((await request({...contact,role:'Property Manager'},{action:'READ'})).status,403);
 for(const delta of [{phoneVerified:false},{verification:undefined},
    {verification:{...contact.verification,validUntil:Date.now()-1}},{sessionActive:false},{residentActive:false}])
   assert.equal((await request({...contact,...delta},{action:'ENABLE',operation:id(),expected:0,version,token:response().token})).status,403);
});
test('rejects stale mappings, extra response data, unsafe links and carrier flags',async()=>{
 for(const extra of [{verifiedPhoneId:id()},{phoneSuffix:'9999'},{terms:'https://example.invalid'},{sendAllowed:true}]){
  const request=residentCare({privateKey,resolve:async()=>contact,send:async()=>Response.json({...response(),...extra})});
  assert.equal((await request({}, {action:'READ'})).status,503);
 }
 let lookups=0;
 const request=residentCare({privateKey,resolve:async()=>++lookups===1?contact:{...contact,contactVersion:id()},
  send:async()=>Response.json(response())});
 assert.equal((await request({}, {action:'READ'})).status,403);
});
test('manager LOOKUP is signed separately and accepts only the matching valid receipt',async()=>{
 const manager={...contact,role:'Property Manager',managerId:id()};
 const evidence={verifiedPhoneId:contact.verification.verifiedPhoneId,consentReceiptId:id(),validUntil:contact.verification.validUntil};
 let out={evidence};
 const lookup=lookupCare({privateKey,send:async(url,opts)=>{
  const data=wire(opts,url);
  assert.deepEqual(data.input,{action:'LOOKUP'});assert.equal(data.managerId,manager.managerId);
  assert.equal(data.assignmentId,contact.assignmentId);assert.equal(data.senderVersion,contact.senderVersion);
  assert.equal(data.role,'Property Manager');assert.equal(data.residentId,contact.residentId);
  return Response.json(out);
 }});
 assert.deepEqual(await lookup(manager),evidence);
 out={evidence:null};assert.equal(await lookup(manager),null);
 for(const delta of [{validUntil:1},{validUntil:evidence.validUntil+1},{verifiedPhoneId:id()},{consentReceiptId:'bad'}, {extra:true}]){
  out={evidence:{...evidence,...delta}};
  await assert.rejects(()=>lookup(manager));
 }
 await assert.rejects(()=>lookup(contact));await assert.rejects(()=>lookup({...manager,managerId:contact.residentId}));
});

const user={id:contact.residentId,roleId:id(),email:'resident@example.invalid',status:'Active',companyId:contact.companyId,
  role:{name:'Tenant'},company:{status:'Active',email:'manager@example.invalid'}};
let authService,registry=new Map(),routes=new Map(),verifyCalls=0;
before(async()=>{
 const src=pathToFileURL(join(__dirname,'..','src')+'/').href;
 const db={user:{findUnique:async()=>user},permission:{findMany:async()=>[]},tenant:{findFirst:async()=>({id:contact.tenantId})},
   company:{findUnique:async()=>user.company},
   $executeRaw:async(sql,...v)=>{
    const q=sql.join('?');
    if(q.includes('INSERT INTO wl_property_sessions')){
      const [sessionId,userId,companyId,roleId,expires]=v;
      registry.set(sessionId,{sessionId,userId,companyId,roleId,expires});return 1;
    }
    if(q.includes("state='REVOKING'")){registry.delete(v[0]);return 1;}
    throw Error('unexpected write');
   },
   $queryRaw:async(sql,...v)=>{
    assert.match(sql.join('?'),/r.name=\?/);
    const rec=registry.get(v[0]);
    return rec&&rec.userId===v[1]&&rec.companyId===v[2]&&rec.roleId===v[3]&&rec.expires>v[4]&&v[5]==='Tenant'?[rec]:[];
   },
   $transaction:async fn=>fn({$queryRaw:async(sql,...v)=>{
    const q=sql.join('?');
    if(q.includes('FROM users u JOIN roles'))return [{phone:contact.phone,residentId:user.id,companyId:user.companyId,tenantId:contact.tenantId}];
    if(q.includes('REGEXP_REPLACE'))return [{id:contact.tenantId}];
    if(q.includes('JOIN leases l'))return [];
    if(q.includes('FROM wl_sms_contacts c'))return [{...contact,verifiedPhoneId:null,invalidated:false,leaseId:null}];
    throw Error('unexpected query');
   },$executeRaw:async sql=>{assert.match(sql.join('?'),/INSERT INTO wl_sms_contacts/);return 1;}})
 };
 globalThis.__wlCare={db,register:(route,...fns)=>routes.set(route,fns),
  encode:x=>Buffer.from(JSON.stringify({...x,exp:Math.floor(Date.now()/1000)+300})).toString('base64url'),
  decode:s=>JSON.parse(Buffer.from(s,'base64url'))};
 const fake={
 'utils/jwt':'export const TokenPayload=0, verifyRefreshToken=globalThis.__wlCare.decode, verifyAccessToken=verifyRefreshToken, generateRefreshToken=globalThis.__wlCare.encode, generateAccessToken=generateRefreshToken;',
 'config/env':'export const communicationsKeysReady=true;',
 'config/database':'export default globalThis.__wlCare.db;',
 'utils/roleHelper':'export const ensureRole=()=>{throw Error("unexpected");};',
 'bcrypt':'export default {compare:async()=>true};',
 'express':'export const Request=0, Response=0, NextFunction=0, Router=()=>({post:globalThis.__wlCare.register,use(){},get(){}});'
 };
 const hooks=registerHooks({
   resolve(spec,ctx,next){
    if(ctx.parentURL?.startsWith(src)){
     const rel=spec.startsWith('.')?new URL(spec,ctx.parentURL).href.slice(src.length).replace(/\.js$/,''):spec;
     if(fake[rel])return {url:'data:text/javascript,'+encodeURIComponent(fake[rel]),shortCircuit:true};
     if(spec.startsWith('.')&&ctx.parentURL===src+'routes/index.ts'&&!['middlewares/auth.middleware','routes/residentSmsCare'].includes(rel))
       return {url:'data:text/javascript,'+encodeURIComponent('export default {}; export const superAdminController={},directSmsController={};'),shortCircuit:true};
     if(spec.startsWith('.'))return {url:src+rel+'.ts',shortCircuit:true};
    }
    return next(spec,ctx);
   },
   load(url,ctx,next){
    if(!url.startsWith(src))return next(url,ctx);
    const source=stripTypeScriptTypes(readFileSync(new URL(url),'utf8'),{mode:'transform'});
    return {format:'module',source:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);\n"+source,shortCircuit:true};
   }
 });
 try{
  await import(src+'routes/index.ts');
  ({authService}=await import(src+'services/auth.service.ts'));
 }finally{hooks.deregister();}
 process.env.WL_PROPERTY_SESSIONS='durable';process.env.WL_RESIDENT_SMS_CARE='enabled';
 process.env.WL_PROPERTY_SIGNING_KEY_B64=Buffer.from(privateKey.export({type:'pkcs8',format:'pem'})).toString('base64');
 globalThis.fetch=async(url,opts)=>{
  const d=wire(opts,url);
  if(d.input.action==='BINDING')return Response.json({binding:{assignmentId:contact.assignmentId,sender:contact.sender,senderVersion:contact.senderVersion}});
  assert.equal(d.phoneVerified,false);assert.equal(d.input.action,'READ');
  verifyCalls++;return Response.json(response());
 };
});
after(()=>{delete globalThis.__wlCare;globalThis.fetch=originalFetch;});
async function invoke(token,body={action:'READ'}){
 const [auth,handler]=routes.get('/portal/tenant/sms-care');
 const headers={authorization:'Bearer '+token};
 const req={headers,headersDistinct:{authorization:[headers.authorization]},body,is:()=>true,query:{},method:'POST',
  originalUrl:'/api/v1/portal/tenant/sms-care'};
 const res={status(n){this.code=n;return this;},json(data){this.data=data;return this;},set(k,v){this[k]=v;}};
 let job;
 await auth(req,res,e=>{if(e)res.status(e.statusCode).json({code:e.code});else job=handler(req,res);});
 await job;
 return res;
}
test('actual property mount and tenant login, refresh, revocation and roles',async()=>{
 const login=await authService.login(user.email,'fixture');
 const claims=globalThis.__wlCare.decode(login.accessToken);
 assert.equal(claims.roleName,'Tenant');assert.ok(registry.has(claims.sid));
 const read=await invoke(login.accessToken);assert.equal(read.code,200);assert.equal(read['Cache-Control'],'no-store');
 const refresh=await authService.refreshToken(login.refreshToken);
 assert.equal(globalThis.__wlCare.decode(refresh.accessToken).sid,claims.sid);
 assert.equal((await invoke(refresh.accessToken)).code,200);
 const token=globalThis.__wlCare.encode({...claims,roleName:'Property Manager'});
 assert.equal((await invoke(token)).code,403);
 assert.equal((await invoke(refresh.accessToken,{action:'LOOKUP'})).code,400);
 registry.delete(claims.sid);
 assert.equal((await invoke(refresh.accessToken)).code,403);
 await assert.rejects(()=>authService.refreshToken(login.refreshToken));
 assert.equal(verifyCalls,2);
});
test('feature disabled preserves preexisting tenant login without durable authority',async()=>{
 process.env.WL_RESIDENT_SMS_CARE='disabled';
 const login=await authService.login(user.email,'fixture');
 assert.equal(globalThis.__wlCare.decode(login.accessToken).sid,undefined);
 assert.equal((await invoke(login.accessToken)).code,503);
 process.env.WL_RESIDENT_SMS_CARE='enabled';
 assert.equal((await invoke(login.accessToken)).code,403);
});
test('automatic BINDING is strictly scoped and accepts only a signed-service binding or explicit null',async()=>{
  const result={assignmentId:contact.assignmentId,senderVersion:contact.senderVersion,sender:contact.sender};
  const seen=[];
  let response={binding:result};
  const bind=bindingCare({privateKey,send:async(url,opts)=>{
    const d=wire(opts,url);seen.push(d);
    assert.deepEqual(Object.keys(d).sort(),['companyId','tenantId','residentId','sessionHash','role','issuedAt','nonce','input',
      ...(d.role==='Property Manager'?['managerId']:[])].sort());
    assert.deepEqual(d.input,{action:'BINDING'});return Response.json(response);
  }});
  assert.deepEqual(await bind(contact),result);
  const manager={...contact,role:'Property Manager',managerId:id()};
  assert.deepEqual(await bind(manager),result);
  assert.equal(seen[1].managerId,manager.managerId);assert.notEqual(seen[0].nonce,seen[1].nonce);
  response={binding:null};assert.equal(await bind(contact),null);
  for(const bad of [{sender:'  '},{assignmentId:'bad'},{senderVersion:'bad'},{extra:true}]){
    response={binding:{...result,...bad}};await assert.rejects(()=>bind(contact));
  }
  response={binding:result,extra:true};await assert.rejects(()=>bind(contact));
  const before=seen.length;
  for(const bad of [{role:'Guest'},{managerId:id()},{role:'Property Manager',managerId:contact.residentId}]){
    await assert.rejects(()=>bind({...contact,...bad}));
  }
  assert.equal(before,seen.length);
});
