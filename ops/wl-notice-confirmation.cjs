'use strict';
const {randomUUID}=require('node:crypto');
const US=/^\+1[2-9]\d{2}[2-9]\d{6}$/;
const sources=new Set(['tenant_signup','app_tenant_profile']);
const active=x=>x===1||x===1n||x===true||x==='1';
const off=x=>x===0||x===0n||x===false||x==='0';
const normalize=s=>{
 if(typeof s!=='string'||!/^\+?[.\d ()-]+$/.test(s))return null;
 const digits=s.replace(/[ .()-]/g,'');
 const value=digits.length===10?'+1'+digits:digits.length===11?'+'+digits:digits;
 return US.test(value)?value:null;
};
const suffix=': You opted in to recurring account, lease and invoice texts. Frequency varies. Msg & data rates may apply. Reply HELP for help or STOP to opt out.';
// Resolve the company, consent and actual recipient entirely on the server.
// An opt-in transition and its audit must commit together before any network call.
async function lock(tx,tenantId){
 const rows=await tx.$queryRawUnsafe('SELECT id,companyId,phone,smsOptIn FROM tenants WHERE id=? FOR UPDATE',tenantId);
 if(rows.length!==1||rows[0].id!==tenantId)throw Error('Unknown tenant');
 return rows[0];
}
async function record(db,params,send,verify,env=process.env){
 const {tenantId,companyId,phoneNumber,optedIn,consentSource,disclosureVersion,origin}=params;
 const enabled=()=>env.WL_NOTICE_CONFIRMATIONS_ENABLED==='true'&&typeof verify==='function'&&typeof send==='function';
 const id='sms-'+randomUUID(),n=normalize(phoneNumber);
 const start=await db.$transaction(async tx=>{
  const t=await lock(tx,tenantId),ts=new Date();
  if(t.companyId!==companyId||typeof optedIn!=='boolean')throw Error('Consent scope mismatch');
  if(optedIn&&t.phone!==phoneNumber)throw Error('Contact changed');
  const newGrant=off(t.smsOptIn)&&optedIn;
  const candidate=newGrant&&n&&companyId&&enabled()&&origin==='app_tenant_profile'&&origin===consentSource&&disclosureVersion==='v1.0';
  await tx.$executeRawUnsafe('UPDATE tenants SET smsOptIn=? WHERE id=?',optedIn?1:0,tenantId);
  // Keep repeated saves from invalidating the only current confirmation while in flight.
  if(optedIn&&active(t.smsOptIn)&&sources.has(origin))return null;
  await tx.$executeRawUnsafe('INSERT INTO sms_consent_logs (id,tenantId,companyId,phoneNumber,action,consentSource,disclosureVersion,createdAt) VALUES (?,?,?,?,?,?,?,?)',
    id,tenantId,companyId,phoneNumber,optedIn?'OPT_IN':'OPT_OUT',consentSource,disclosureVersion,ts);
  if(!candidate)return null;
  await tx.$executeRawUnsafe('INSERT INTO wl_notice_confirmations (consentId,companyId,tenantId,state,recordedAt,updatedAt) VALUES (?,?,?,?,?,?)',
    id,companyId,tenantId,'NEW',ts,ts);
  return Object.freeze({consentId:id,companyId,tenantId,phone:n,origin,disclosureVersion,purpose:'ACCOUNT_NOTIFICATION',recordedAt:ts.getTime()});
 });
 if(!start)return;
 const change=(tx,prior,state,sid=null)=>tx.$executeRawUnsafe(
  'UPDATE wl_notice_confirmations SET state=?,messageSid=?,updatedAt=? WHERE consentId=? AND companyId=? AND tenantId=? AND state=?',
  state,sid,new Date(),id,companyId,tenantId,prior);
 let prior='NEW';
 try{
  // No retries. Verifier must fail closed on missing ownership, opt-out or
  // registration information. Never trust a phone or campaign from HTTP input.
  const proof=Object.freeze({...await verify(start)});
  const eligible=()=>enabled()&&proof&&/^[a-f0-9]{64}$/.test(proof.scopeHash)&&Object.keys(start).every(k=>start[k]===proof[k])&&
   proof.phoneVerified===true&&proof.ownershipActive===true&&proof.suppressed===false&&
   proof.approved===true&&proof.registration==='REGISTERED'&&proof.noticeScope===true&&
   proof.keywordOwner==='TWILIO'&&US.test(proof.from)&&proof.from!==n&&
   /^AC[0-9a-f]{32}$/i.test(proof.accountSid)&&/^MG[0-9a-f]{32}$/i.test(proof.serviceSid)&&
   /^CM[0-9a-f]{32}$/i.test(proof.campaignSid)&&/^BN[0-9a-f]{32}$/i.test(proof.brandSid)&&
   Number.isSafeInteger(proof.expires)&&proof.expires>Date.now()&&proof.expires<=start.recordedAt+90000&&
   /^[\p{L}\p{N} .&'’(),-]{2,100}$/u.test(proof.sender)&&typeof proof.sender==='string'&&
   proof.sender.trim()===proof.sender&&/\p{L}/u.test(proof.sender)&&proof.confirmationBody===proof.sender+suffix;
  const claimed=await db.$transaction(async tx=>{
   const t=await lock(tx,tenantId);
   const rows=await tx.$queryRawUnsafe('SELECT id,createdAt FROM sms_consent_logs WHERE tenantId=? ORDER BY createdAt DESC LIMIT 2',tenantId);
   if(!eligible()||t.companyId!==companyId||!active(t.smsOptIn)||normalize(t.phone)!==n||
    rows[0]?.id!==id||rows[1]&&+new Date(rows[0].createdAt)<=+new Date(rows[1].createdAt))return false;
   return await tx.$executeRawUnsafe('UPDATE wl_notice_confirmations SET state=?,scopeHash=?,updatedAt=? WHERE consentId=? AND tenantId=? AND companyId=? AND state=?',
     'CLAIMED',proof.scopeHash,new Date(),id,tenantId,companyId,'NEW')===1;
  });
  if(!claimed||!eligible()){await change(db,claimed?'CLAIMED':'NEW','HELD');return}
  prior='CLAIMED';
  const result=await send({companyId,to:n,body:proof.confirmationBody},
    {from:proof.from,accountSid:proof.accountSid,expires:proof.expires,program:proof.program});
  if(result?.success===true&&/^SM[a-f0-9]{32}$/i.test(result.sid)){
   await change(db,prior,'ACCEPTED',result.sid);
  }else await change(db,prior,'UNKNOWN');
 }catch{
  // A crash may leave CLAIMED. Neither UNKNOWN nor CLAIMED can be resent.
  await change(db,prior,prior==='NEW'?'HELD':'UNKNOWN').catch(()=>{});
  console.warn('[Notice confirmation] Reconcile the original receipt');
 }
}
module.exports={record};
