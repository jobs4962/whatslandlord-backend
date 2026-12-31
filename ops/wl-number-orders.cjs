'use strict';
// Node 22+, trusted property server only. No supplier client, mobile secrets or retries.
const {createHash,randomUUID,sign}=require('node:crypto');
const origin='https://property.whatslandlord.com';
const prefix='/integrations/whatslandlord/numbers/';
const plain=x=>x!==null&&typeof x==='object'&&Object.getPrototypeOf(x)===Object.prototype;
const exact=(x,keys)=>plain(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/.test(v);
const phone=v=>typeof v==='string'&&/^\+1[2-9]\d{9}$/.test(v);
const offer=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const money=v=>typeof v==='string'&&/^\d+$/.test(v);
const label=v=>typeof v==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(v);
const bool=v=>typeof v==='boolean';
const sorted=v=>plain(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])):v;
const fail=(code,status,requestId)=>Object.assign(new Error(code),{code,status,...(requestId?{requestId}:{})});
const actorKeys=['appUserId','companyId','verifiedEmail','accountActive','primaryManager','subscriptionActive'];
function validActor(a){
 return exact(a,actorKeys)&&uuid(a.appUserId)&&uuid(a.companyId)&&typeof a.verifiedEmail==='string'&&
  a.verifiedEmail.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.verifiedEmail)&&
  a.accountActive===true&&a.primaryManager===true&&a.subscriptionActive===true;
}
function input(op,x){
 if(op==='search'&&(exact(x,['areaCode'])||exact(x,['areaCode','limit']))){
  const {areaCode,limit=10}=x;
  if(Number.isInteger(areaCode)&&areaCode>=201&&areaCode<=989&&Number.isInteger(limit)&&limit>=1&&limit<=30)
   return {areaCode,limit};
 }
 if(op==='status'&&exact(x,['requestId'])&&uuid(x.requestId))return {requestId:x.requestId};
 if(op==='purchase'&&exact(x,['requestId','phoneNumber','offer','confirmed'])&&uuid(x.requestId)&&
    phone(x.phoneNumber)&&offer(x.offer)&&x.confirmed===true)
  return {requestId:x.requestId,phoneNumber:x.phoneNumber,offer:x.offer,confirmed:true};
 throw fail('INVALID_ORDER',400);
}
function policy(p){
 const counts=['maximumNumbers','includedActiveNumbers','activeNumbers','additionalActiveNumbers'];
 return exact(p,[...counts,'additionalMonthlyFeeMicros','monthlyAdditionalFeeMicros','currency','exceedsLimit','customerChargingEnabled'])&&
  counts.every(k=>Number.isSafeInteger(p[k])&&p[k]>=0)&&money(p.additionalMonthlyFeeMicros)&&money(p.monthlyAdditionalFeeMicros)&&
  p.currency==='USD'&&bool(p.exceedsLimit)&&p.customerChargingEnabled===false;
}
function safeResponse(action,r,q,a){
 const p=r?.property;
 if(!exact(p,['companyId','appUserId','organizationId'])||p.companyId!==a.companyId||p.appUserId!==a.appUserId||
    !uuid(p.organizationId))throw Error();
 if(action==='search'){
  if(!exact(r,['policy','remaining','purchaseEnabled','items','property'])||!policy(r.policy)||!bool(r.purchaseEnabled)||
     !Number.isSafeInteger(r.remaining)||r.remaining<0||r.remaining>r.policy.maximumNumbers||!Array.isArray(r.items)||
     r.items.length>q.limit||(r.purchaseEnabled&&!r.remaining))throw Error();
  const caps=['voice','sms','mms','lisa'];
  for(const i of r.items){
   const fields=['phoneNumber','offer','currency','additionalMonthlyMicros','eligible'];
   for(const k of ['locality','region'])if(typeof i?.[k]==='string')fields.push(k);
   if(!exact(i,fields)||!phone(i.phoneNumber)||!i.phoneNumber.startsWith('+1'+q.areaCode)||!offer(i.offer)||
      i.currency!=='USD'||!money(i.additionalMonthlyMicros)||!exact(i.eligible,caps)||!caps.every(k=>bool(i.eligible[k])))throw Error();
  }
  return {policy:r.policy,remaining:r.remaining,purchaseEnabled:r.purchaseEnabled,items:r.items};
 }
 const n=r.number,s=r.services;
 if(!exact(r,['requestId','status','number','extension','services','voice','history','usage','billing',
     'invoiceDraft','updatedAt','mediaVerified','property'])||r.requestId!==q.requestId||!label(r.status)||
    !plain(n)||!uuid(n.id)||!phone(n.e164)||n.organizationId!==p.organizationId||!label(n.status)||
    !bool(n.smsEnabled)||!bool(n.voiceEnabled)||(q.phoneNumber&&q.phoneNumber!==n.e164)||
    !(r.extension===null||typeof r.extension==='string')||!policy(r.billing)||r.mediaVerified!==false||
    (s!==null&&(!exact(s,['extension','callerId','inbound','outbound','lisa','reception','a2p','sms','mms'])||
      !Object.values(s).every(label))))throw Error();
 // Keep internal mapping, audit, invoice and usage details off mobile.
 return {requestId:r.requestId,status:r.status,number:{id:n.id,e164:n.e164,status:n.status,
   smsEnabled:n.smsEnabled,voiceEnabled:n.voiceEnabled},extension:r.extension,services:s,billing:r.billing};
}
async function json(response){
 if(response.redirected||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw Error();
 let bytes=0;
 const chunks=[];
 for await(const chunk of response.body){
  if((bytes+=chunk.length)>262144)throw Error();
  chunks.push(chunk);
 }
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function createNumberOrders({privateKey,resolveBuyer,request=globalThis.fetch}){
 if(privateKey?.type!=='private'||privateKey.asymmetricKeyType!=='ed25519'||
    typeof resolveBuyer!=='function'||typeof request!=='function')throw Error('Missing trusted order binding');
 // The Hetzner reservation is authoritative across processes and restarts.
 // The recent-ID cache holds only fingerprints. It never stores responses or bearer tokens.
 const recent=new Map();
 async function authorize(context){
  let actor;
  try{actor=await resolveBuyer(context);}catch{throw fail('ORDER_AUTH_UNAVAILABLE',503);}
  if(!validActor(actor))throw fail('ORDER_FORBIDDEN',403);
  return Object.freeze({...actor});
 }
 async function execute(action,context,x){
  const q=input(action,x),a=await authorize(context);
  const {appUserId,companyId,verifiedEmail,accountActive,primaryManager,subscriptionActive}=a;
  let op=action;
  if(action==='purchase'){
   const fingerprint=createHash('sha256').update(JSON.stringify([companyId,appUserId,q.phoneNumber,q.offer])).digest('hex');
   const saved=recent.get(q.requestId);
   if(saved&&saved!==fingerprint)throw fail('ORDER_CONFLICT',409,q.requestId);
   if(saved)op='status';
   else{
    if(recent.size>=1024)recent.delete(recent.keys().next().value);
    recent.set(q.requestId,fingerprint);
   }
  }
  const path=prefix+op;
  const data={...(op==='status'?{requestId:q.requestId}:q),buyer:{appUserId,companyId,verifiedEmail,issuedAt:Date.now()},
   authorization:{nonce:randomUUID(),accountActive,primaryManager,subscriptionActive}};
  const body=JSON.stringify(sorted(data));
  const signature=sign(null,Buffer.from(['WL-NUMBERS-1','property-01','POST',path,body].join('\n')),privateKey).toString('base64url');
  const uncertain=()=>action==='purchase'?fail('CHECK_ORDER_STATUS',503,q.requestId):fail('ORDER_UNAVAILABLE',503,q.requestId);
  let r;
  try{
   r=await request(origin+path,{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/json',authorization:'Bearer wl_prop_v1.property-01.'+signature},body});
  }catch{throw uncertain();}
  if(r?.status!==200){
   if([400,403,404,409].includes(r?.status))throw fail(({400:'INVALID_ORDER',403:'ORDER_FORBIDDEN',
    404:'ORDER_NOT_FOUND',409:'ORDER_CONFLICT'})[r.status],r.status,q.requestId);
   throw uncertain();
  }
  let value;
  try{value=safeResponse(op,await json(r),q,a);}catch{throw uncertain();}
  const fresh=await authorize(context);
  if(actorKeys.some(k=>fresh[k]!==a[k]))throw fail('ORDER_FORBIDDEN',403,q.requestId);
  return value;
 }
 return Object.freeze({search:(ctx,q)=>execute('search',ctx,q),purchase:(ctx,q)=>execute('purchase',ctx,q),
  status:(ctx,q)=>execute('status',ctx,q)});
}
module.exports={createNumberOrders};
