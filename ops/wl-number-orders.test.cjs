'use strict';
// Offline only. No live key, provider client, mobile login or network requests.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {generateKeyPairSync,randomUUID:id,verify}=require('node:crypto');
const {createNumberOrders}=require('./wl-number-orders.cjs');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const actor={companyId:id(),appUserId:id(),verifiedEmail:'manager@example.invalid',
  accountActive:true,subscriptionActive:true,primaryManager:true};
const property={companyId:actor.companyId,appUserId:actor.appUserId,organizationId:id()};
const item={phoneNumber:'+12125550101',offer:'b'.repeat(64),currency:'USD',additionalMonthlyMicros:'0',
  locality:'New York',region:'NY',eligible:{voice:true,sms:false,mms:false,lisa:false}};
const order={requestId:id(),phoneNumber:item.phoneNumber,offer:item.offer,confirmed:true};
const policy={maximumNumbers:4,includedActiveNumbers:1,activeNumbers:0,additionalActiveNumbers:0,
  additionalMonthlyFeeMicros:'5000000',monthlyAdditionalFeeMicros:'0',currency:'USD',exceedsLimit:false,customerChargingEnabled:false};
const result={property,policy,remaining:4,purchaseEnabled:true,items:[item]};
const stamp=new Date().toISOString();
const receipt={property,requestId:order.requestId,status:'PARTIAL',extension:'1000',
  number:{id:id(),organizationId:property.organizationId,e164:item.phoneNumber,label:null,status:'ACTIVE',voiceEnabled:true,
    smsEnabled:true,mmsEnabled:false,whatsappEnabled:false,faxEnabled:false,createdAt:stamp,updatedAt:stamp},
  services:{extension:'SIP_PENDING',callerId:'CONFIGURED',inbound:'SIP_PENDING',outbound:'SIP_PENDING',lisa:'EXCLUDED',
    reception:'EXCLUDED',a2p:'REGISTERED',sms:'NOTICES_ONLY',mms:'EXCLUDED'},billing:{...policy,activeNumbers:1},
  invoiceDraft:null,history:[],usage:{calls:[],messages:[]},updatedAt:stamp,mediaVerified:false,
  voice:{carrierEnabled:true,endpointApplied:false,registration:'UNVERIFIED',audio:'UNVERIFIED'}};
const create=(request,buyer=async()=>actor)=>createNumberOrders({privateKey,request,resolveBuyer:buyer});
const canonical=v=>v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
test('three exact canonical signed calls, fresh proofs, matching quote/order and limited response',async()=>{
 const calls=[],nonces=new Set();
 const client=create(async(url,opts)=>{
   const {pathname}=new URL(url),action=pathname.split('/').pop();
   assert.equal(url,'https://property.whatslandlord.com/integrations/whatslandlord/numbers/'+action);
   assert.equal(opts.method,'POST');assert.equal(opts.redirect,'error');assert.equal(opts.cache,'no-store');
   assert.equal(opts.headers['content-type'],'application/json');assert.ok(opts.signal instanceof AbortSignal);
   assert.match(opts.headers.authorization,/^Bearer wl_prop_v1\.property-01\.[\w-]{86}$/);
   const bytes=Buffer.from(['WL-NUMBERS-1','property-01','POST',pathname,opts.body].join('\n'));
   const signature=Buffer.from(opts.headers.authorization.split('.').at(-1),'base64url');
   assert.ok(verify(null,bytes,publicKey,signature));assert.ok(!verify(null,Buffer.concat([bytes,Buffer.from(' ')]),publicKey,signature));
   const {buyer,authorization,...input}=JSON.parse(opts.body);
   assert.equal(canonical({buyer,authorization,...input}),opts.body);
   assert.ok(Math.abs(buyer.issuedAt-Date.now())<5000);
   assert.deepEqual(buyer,{companyId:actor.companyId,appUserId:actor.appUserId,verifiedEmail:actor.verifiedEmail,issuedAt:buyer.issuedAt});
   assert.deepEqual(authorization,{nonce:authorization.nonce,accountActive:true,subscriptionActive:true,primaryManager:true});
   nonces.add(authorization.nonce);calls.push(action);
   assert.deepEqual(input,action==='search'?{areaCode:212,limit:10}:action==='purchase'?order:{requestId:order.requestId});
   return Response.json(action==='search'?result:receipt);
 });
 const search=await client.search({}, {areaCode:212});
 assert.equal(search.items[0].offer,item.offer);assert.ok(!('property' in search));
 const purchase=await client.purchase({},order);assert.equal(purchase.number.e164,item.phoneNumber);
 assert.equal(purchase.services.sms,'NOTICES_ONLY');assert.ok(!('usage' in purchase));
 assert.deepEqual(await client.status({},{requestId:order.requestId}),purchase);
 assert.deepEqual(calls,['search','purchase','status']);assert.equal(nonces.size,3);
});
test('wrong or incomplete identity, inactive scope and unconfirmed checkout never reach transport',async()=>{
 let calls=0;
 const never=async()=>{calls++;throw Error();};
 assert.throws(()=>createNumberOrders({privateKey:publicKey,resolveBuyer:async()=>actor,request:never}));
 for(const change of [{companyId:'x'},{verifiedEmail:''},{accountActive:false},{subscriptionActive:false},
    {primaryManager:false},{extra:true}]){
   await assert.rejects(create(never,async()=>({...actor,...change})).purchase({},order),{code:'ORDER_FORBIDDEN'});
 }
 const c=create(never);
 for(const change of [{confirmed:false},{confirmed:1},{offer:'x'},{requestId:null},{phoneNumber:'123'},{buyer:actor}]){
   await assert.rejects(c.purchase({},{...order,...change}),{code:'INVALID_ORDER'});
 }
 await assert.rejects(c.search({},{areaCode:100}),{code:'INVALID_ORDER'});
 await assert.rejects(c.status({},{requestId:id(),companyId:actor.companyId}),{code:'INVALID_ORDER'});
 assert.equal(calls,0);
});
test('one paid action for concurrent confirmations, status-only replay and conflicting input rejected',async()=>{
 const calls=[];
 const c=create(async url=>{calls.push(new URL(url).pathname.split('/').pop());return Response.json(receipt);});
 const two=await Promise.all([c.purchase({},order),c.purchase({},order)]);
 assert.deepEqual(two[0],two[1]);
 await c.purchase({},order);
 await assert.rejects(c.purchase({},{...order,offer:'d'.repeat(64)}),{status:409,code:'ORDER_CONFLICT'});
 assert.deepEqual(calls,['purchase','status','status']);
});
test('ambiguous timeout triggers no retry and keeps original request ID for recovery',async()=>{
 const calls=[];
 const c=create(async url=>{calls.push(new URL(url).pathname.split('/').pop());
   if(calls.length===1)throw Error('uncertain');
   return Response.json(receipt);
 });
 await assert.rejects(c.purchase({},order),{status:503,code:'CHECK_ORDER_STATUS',requestId:order.requestId});
 assert.deepEqual(calls,['purchase']);
 await c.purchase({},order);assert.deepEqual(calls,['purchase','status']);
});
test('reject scope drift, wrong request, altered number, invalid price and redirects',async()=>{
 for(const changed of [{requestId:id()},{property:{...property,companyId:id()}},{property:{...property,appUserId:id()}},
    {number:{...receipt.number,organizationId:id()}},{number:{...receipt.number,e164:'+12125550109'}},
    {services:{...receipt.services,token:'redacted'}},{extra:true}]){
   await assert.rejects(create(async()=>Response.json({...receipt,...changed})).purchase({},order),{code:'CHECK_ORDER_STATUS'});
 }
 for(const changed of [{policy:{...policy,currency:'EUR'}},{items:[{...item,offer:'bad'}]},{extra:true}]){
   await assert.rejects(create(async()=>Response.json({...result,...changed})).search({},{areaCode:212}),{code:'ORDER_UNAVAILABLE'});
 }
 const query={requestId:order.requestId};
 await assert.rejects(create(async()=>new Response(null,{status:307})).status({},query),{status:503});
 await assert.rejects(create(async()=>Response.json({private:'example'},{status:404})).status({},query),{code:'ORDER_NOT_FOUND'});
 let active=true;
 const c=create(async()=>{active=false;return Response.json(receipt);},async()=>active?actor:null);
 await assert.rejects(c.status({},query),{code:'ORDER_FORBIDDEN'});
});
test('signing preflight rejects missing, malformed and unrelated keys without returning material',()=>{
 const {check}=require('./wl-check-property-key.cjs');
 assert.equal(check(()=>{throw Error('sensitive');}),'MISSING_OR_INVALID');
 assert.equal(check(()=>Buffer.from('not a key')),'MISSING_OR_INVALID');
 assert.equal(check(()=>privateKey),'MISMATCH');
});
