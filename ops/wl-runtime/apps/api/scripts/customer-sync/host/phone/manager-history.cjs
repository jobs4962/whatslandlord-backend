'use strict';
// This is a projection of authenticated owner history, never a second call ledger.
const {uuid,requireLine:check}=require('./manager-line.cjs');
const states=new Set(['CREATED','AUTHORIZED','ORIGINATE_PENDING','ORIGINATED','RINGING','ANSWERED','TERMINATING','ENDED','FAILED']);
const pins=['organizationId','communicationsUserId','sessionId','propertySessionId','phoneNumberId','endpointId',
 'companyId','userId','orderId','businessE164','appSessionRef'];
const ms=value=>value==null?null:Date.parse(value);
function summarize(a,r){
 if(!r||r.organizationId!==a.organizationId)return null;
 if(r.direction==='OUTBOUND'){
  if(r.initiatedByUserId!==a.communicationsUserId||r.fromEndpointId!==a.endpointId||
     r.callerIdentityPhoneNumberId!==a.phoneNumberId)return null;
 }else if(r.direction==='INBOUND'){
  if(r.toEndpointId!==a.endpointId||r.destination!==a.businessE164)return null;
 }else return null;
 check(uuid(r.id)&&states.has(r.state));
 const created=ms(r.createdAt),answered=ms(r.answeredAt),ended=ms(r.endedAt??r.failedAt);
 check(Number.isSafeInteger(created)&&[answered,ended].every(t=>t===null||Number.isSafeInteger(t)));
 check(answered===null||ended===null||answered<=ended);
 const code=r.failureCode;
 let outcome=r.state;
 if(r.state==='FAILED'){
  if(['SIP_486','SIP_600','TWILIO_BUSY'].includes(code))outcome='BUSY';
  if(['SIP_408','TWILIO_NO_ANSWER'].includes(code))outcome='NO_ANSWER';
  if(['SIP_480','SIP_503'].includes(code))outcome='UNAVAILABLE';
  if(code==='TWILIO_CANCELED')outcome='CANCELED';
 }
 return {callId:r.id,direction:r.direction,state:r.state,outcome,createdAt:created,answeredAt:answered,endedAt:ended,
  durationSeconds:answered!==null&&ended!==null?Math.floor((ended-answered)/1000):null};
}
function managerHistory({authorize,ownerOrigin,fetchImpl=fetch}){
 check(new URL(ownerOrigin).origin===ownerOrigin&&ownerOrigin.startsWith('https://'));
 return async (req,res)=>{
  res.set('Cache-Control','no-store');
  const hold=n=>res.status(n).json({code:'HISTORY_UNAVAILABLE'});
  const b=req.body;
  if(!b||Object.getPrototypeOf(b)!==Object.prototype||Object.keys(req.query||{}).length||
     Object.keys(b).some(k=>k!=='limit'&&k!=='cursor')||
     ('cursor'in b&&!uuid(b.cursor))||('limit'in b&&(!Number.isInteger(b.limit)||b.limit<1||b.limit>50)))return hold(400);
  let a;
  const grant=async()=>{
   const s=req.user;
   check(s?.isPrimary===true&&s.roleName==='Property Manager'&&s.exp*1000>Date.now());
   const x=await authorize(s);
   check(x.expires>Date.now()&&x.companyId===s.companyId&&x.userId===s.userId&&x.propertySessionId===s.sessionId&&
    x.primaryManager===true&&x.ownsActiveNumber===true&&x.callerIdAuthorized===true&&x.sessionActive===true&&
    pins.slice(0,9).every(k=>uuid(x[k]))&&/^\+[1-9]\d{7,14}$/.test(x.businessE164)&&
    typeof x.ownerAccessToken==='string'&&/^[!-~]{1,16384}$/.test(x.ownerAccessToken));
   return x;
  };
  try{a=await grant()}catch{return hold(403)}
  try{
   const url=new URL('/api/v1/organizations/'+a.organizationId+'/telephony/calls/page',ownerOrigin);
   url.searchParams.set('limit',String(b.limit??20));
   if(b.cursor)url.searchParams.set('cursor',b.cursor);
   const r=await fetchImpl(url.href,{method:'GET',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(6500),
    headers:{Authorization:'Bearer '+a.ownerAccessToken}});
   if(!r.ok){await r.body?.cancel();return hold([401,403].includes(r.status)?403:503)}
   const page=await r.json();
   check(Array.isArray(page.items)&&page.items.length<=(b.limit??20)&&
     (page.nextCursor===null||uuid(page.nextCursor)));
   const items=page.items.map(row=>summarize(a,row)).filter(Boolean);
   check(new Set(items.map(i=>i.callId)).size===items.length);
   const after=await grant();
   if(!pins.every(k=>a[k]===after[k]))return hold(403);
   return res.status(200).json({businessE164:a.businessE164,items,nextCursor:page.nextCursor});
  }catch{return hold(503)}
 };
}
module.exports={managerHistory};
