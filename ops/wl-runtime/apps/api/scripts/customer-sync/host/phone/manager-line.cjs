'use strict';
const {createHash,createPublicKey}=require('node:crypto');
const uuid=v=>typeof v==='string'&&/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(v);
function requireLine(ok){if(!ok)throw Error('LINE_UNAVAILABLE')}
function installation({deviceKey,publicKey}){
 requireLine(typeof publicKey==='string' && /^[\w-]{392}$/.test(publicKey));
 const der=Buffer.from(publicKey,'base64url');
 requireLine('sha256:'+createHash('sha256').update(der).digest('hex')===deviceKey &&
   der.toString('base64url')===publicKey);
 const key=createPublicKey({key:der,format:'der',type:'spki'});
 requireLine(key.asymmetricKeyType==='rsa'&&key.asymmetricKeyDetails.modulusLength===2048&&
   key.asymmetricKeyDetails.publicExponent===65537n&&key.export({type:'spki',format:'der'}).equals(der));
 return key;
}
const bound=['companyId','userId','propertySessionId','appSessionRef','organizationId','communicationsUserId',
 'sessionId','phoneNumberId','endpointId','orderId','deviceKey','extension','businessE164','installationId'];
async function current(authority,s,deviceKey){
 requireLine(s?.roleName==='Property Manager'&&s.isPrimary===true&&s.email&&uuid(s.sessionId)&&
    Number.isSafeInteger(s.exp)&&s.exp*1000>Date.now());
 const a=Object.freeze({...await authority(s)});
 requireLine(['active','sessionActive','approvedDevice','primaryManager','companyLinkApproved','emailVerified',
   'ownsActiveNumber','callerIdAuthorized'].every(k=>a[k]===true) &&
   a.userId===s.userId&&a.companyId===s.companyId&&a.email===s.email&&a.propertySessionId===s.sessionId&&
   ['companyId','userId','organizationId','communicationsUserId','sessionId','phoneNumberId','orderId',
    'endpointId','installationId'].every(k=>uuid(a[k]))&&
   /^[a-f0-9]{64}$/.test(a.appSessionRef)&&a.deviceKey===deviceKey&&/^sha256:[a-f0-9]{64}$/.test(deviceKey)&&
   /^\+[1-9]\d{7,14}$/.test(a.businessE164)&&typeof a.extension==='string'&&/^\d{2,12}$/.test(a.extension)&&
   Number.isSafeInteger(a.expires)&&a.expires>Date.now()&&s.exp*1000>Date.now());
 return a;
}
function same(a,b){return bound.every(k=>a[k]===b[k])}
function registration(a,line){
 return line && uuid(a.deviceId)&&a.ownsDevice===true&&a.exclusiveCallingProfile===true&&a.profileState==='BOUND'&&
    ['deviceId','organizationId','communicationsUserId','sessionId','phoneNumberId','endpointId',
     'deviceKey','extension','businessE164','credentialVersion'].every(k=>line[k]===a[k])&&
    Number.isSafeInteger(a.credentialVersion)&&a.credentialVersion>0&&line.transport==='tls'&&
    line.registration==='REGISTERED'&&line.outboundReady===true&&line.endpointApplied===true&&
    Number.isSafeInteger(line.expires)&&line.expires>Date.now();
}
// Read-only. A status query must never create a device, claim a password or reset a profile.
function managerLineHandler({authority,readLine}){
 return async (req,res)=>{
  res.set('Cache-Control','no-store');
  const hold=status=>res.status(status).json({code:'LINE_UNAVAILABLE'});
  try{
   const s=req.user,b=req.body;
   if(Object.keys(req.query||{}).length||Object.keys(b||{}).sort().join()!=='deviceKey,publicKey')return hold(400);
   try{installation(b)}catch{return hold(400)}
   const a=await current(authority,s,b.deviceKey);
   if(!uuid(a.deviceId)||a.ownsDevice!==true)return hold(409);
   const line=await readLine(s,a.deviceId);
   const after=await current(authority,s,b.deviceKey);
   if(!same(a,after)||!registration(a,line)||!registration(after,line))return hold(409);
   return res.status(200).json({companyId:s.companyId,userId:s.userId,deviceKey:b.deviceKey,
     registration:'REGISTERED',outboundReady:true,expires:Math.min(line.expires,after.expires,s.exp*1000,Date.now()+15000)});
  }catch{return hold(403)}
 };
}
module.exports={managerLineHandler,current,registration,same,uuid,installation,requireLine};
