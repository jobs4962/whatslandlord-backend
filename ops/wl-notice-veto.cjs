'use strict';
const {createHash,sign,randomUUID}=require('node:crypto');
const {signature,path,uuid,exact}=require('./resident-care.cjs');
function scopeHash(s,p){
 const ids=[s.companyId,s.tenantId,s.residentId,s.contactVersion,s.leaseId,s.verifiedPhoneId,p.assignmentId,p.senderVersion];
 if(!ids.every(uuid))throw Error('Missing notice proof');
 const scope=[...ids,s.phone,p.from,p.phoneSid,p.accountSid,p.brandSid,p.serviceSid,p.campaignSid,p.usa2pSid,p.campaignId,p.sender,p.displayName,p.confirmationBody];
 // Preserve existing notification-only hashes exactly. A change of program
 // must never convert a pre-existing confirmation into a Mixed receipt.
 if(p.useCase==='MIXED'||p.useCase==='LOW_VOLUME')scope.push(p.useCase,p.reviewedPurposes,p.eventCampaign);
 return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}
// A negative answer or a missing service always holds. A clear answer alone
// grants no consent. The caller must separately validate the current receipt.
async function clear(s,p,key,send,receipt){
 const {companyId,tenantId,residentId,phone}=s;
 const {assignmentId,senderVersion,from,phoneSid}=p;
 const input={action:'NOTICE_STATUS'},issuedAt=Date.now(),nonce=randomUUID();
 // A receipt-less check is for legacy status queries only. Both notice send
 // paths supply the original, server-recorded opt-in, never the request time.
 let evidence={};
 if(receipt!==undefined){
  const {consentId:id,recordedAt:consentAt}=receipt||{};
  if(typeof id!=='string'||!/^sms-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)||
     !Number.isSafeInteger(consentAt)||consentAt<1000000000000||consentAt>issuedAt)return false;
  evidence={consentAt,consentId:id.slice(4)};
 }
 const raw=Buffer.from(JSON.stringify({companyId,tenantId,residentId,assignmentId,senderVersion,from,phoneSid,phone,
   purpose:'ACCOUNT_NOTIFICATION',...evidence,issuedAt,nonce,input}));
 const authorization='Bearer wl_care_v1.property-01.'+sign(null,signature(raw),key).toString('base64url');
 const r=await send('https://property.whatslandlord.com'+path,{method:'POST',redirect:'error',cache:'no-store',
  headers:{'content-type':'application/json',authorization},body:raw,signal:AbortSignal.timeout(2200)});
 if(r.status!==200||!/^application\/json(?:;|$)/i.test(r.headers.get('content-type')||''))return false;
 const b=await r.json();
 return exact(b,'clear')&&b.clear===true&&Date.now()-issuedAt<3000;
}
module.exports={scopeHash,clear};
