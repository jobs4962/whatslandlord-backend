'use strict'
const C=require('node:crypto')
const path='/integrations/whatslandlord/resident/sms-care'
const version='care-2026-12-31.1'
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x)
const exact=(x,fields)=>x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===fields.split(' ').length&&fields.split(' ').every(k=>Object.hasOwn(x,k))
function valid(x){
 if(!x||!['READ','ENABLE','DISABLE'].includes(x.action))return false
 if(x.action==='READ')return exact(x,'action')
 if(!uuid(x.operation))return false
 if(x.action==='DISABLE')return exact(x,'action operation')
 return exact(x,'action operation expected version token')&&x.version===version&&Number.isSafeInteger(x.expected)&&x.expected>=0&&
 typeof x.token==='string'&&/^[0-9]{13}[.][a-f0-9]{64}$/.test(x.token)
}
function signature(raw){return Buffer.concat([Buffer.from('WL-RESIDENT-CARE-1\nproperty-01\nPOST\n'+path+'\n'),raw])}
function identity(s){
 return s&&s.role==='Tenant'&&s.sessionActive===true&&s.residentActive===true&&s.authorized===true&&
 [s.companyId,s.tenantId,s.residentId,s.contactVersion].every(uuid)&&typeof s.phone==='string'&&/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(s.phone)&&
 typeof s.sender==='string'&&s.sender.trim()===s.sender&&/^[\p{L}\p{N} .&'’(),-]{2,100}$/u.test(s.sender)&&
 typeof s.sessionHash==='string'&&/^[a-f0-9]{64}$/.test(s.sessionHash)&&['app_tenant_profile','web_tenant_profile'].includes(s.source)
}
const origin='https://property.whatslandlord.com'
const proof=v=>exact(v,'leaseId verifiedPhoneId validUntil')&&[v.leaseId,v.verifiedPhoneId].every(uuid)&&
 Number.isSafeInteger(v.validUntil)&&v.validUntil>Date.now()
const validSender=x=>typeof x==='string'&&x.trim()===x&&/^[\p{L}\p{N} .&'’(),-]{2,100}$/u.test(x)
function postSigned(privateKey,send){
 if(privateKey?.asymmetricKeyType!=='ed25519'||privateKey.type!=='private')throw Error('Signing key required')
 return async envelope=>{
  const raw=Buffer.from(JSON.stringify(envelope))
  const auth='Bearer wl_care_v1.property-01.'+C.sign(null,signature(raw),privateKey).toString('base64url')
  const r=await send(origin+path,{method:'POST',body:raw,redirect:'error',cache:'no-store',
   signal:AbortSignal.timeout(2000),headers:{'content-type':'application/json',authorization:auth}})
  if(!/^application\/json(?:;|$)/i.test(r.headers.get('content-type')||''))throw Error('Invalid response')
  const chunks=[]
  let n=0
  for await(const chunk of r.body){
   n+=chunk.byteLength
   if(n>8192)throw Error('Invalid response')
   chunks.push(chunk)
  }
  return {status:r.status,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))}
 }
}
// Ask the assignment owner directly, before composing a resident or manager proof.
// The mobile contract has no BINDING action and never supplies sender data.
function bindingCare({privateKey,send=fetch}){
 const post=postSigned(privateKey,send)
 return async s=>{
  const {companyId,tenantId,residentId,sessionHash,role,managerId}=s
  const manager=role==='Property Manager'
  if(![companyId,tenantId,residentId].every(uuid)||typeof sessionHash!=='string'||!/^[a-f0-9]{64}$/.test(sessionHash)||
     (manager?(!uuid(managerId)||managerId===residentId):(role!=='Tenant'||managerId!==undefined)))
    throw Error('Invalid binding request')
  const {status,body}=await post({companyId,tenantId,residentId,sessionHash,role,...(manager?{managerId}:{}),
   issuedAt:Date.now(),nonce:C.randomUUID(),input:{action:'BINDING'}})
  if(status!==200||!exact(body,'binding'))throw Error('Binding unavailable')
  const b=body.binding
  if(b===null)return null
  if(!exact(b,'assignmentId sender senderVersion')||![b.assignmentId,b.senderVersion].every(uuid)||!validSender(b.sender))
   throw Error('Invalid binding')
  return b
 }
}
function client(privateKey,send){
 const post=postSigned(privateKey,send)
 return async(s,input,manager=false)=>{
  const {companyId,tenantId,residentId,phone,sender,contactVersion,sessionHash,source,assignmentId,senderVersion}=s
  const disable=input.action==='DISABLE'
  const verification=disable||s.phoneVerified!==true?undefined:s.verification
  if(!disable&&![assignmentId,senderVersion].every(uuid))throw Error('Missing sender binding')
  if(verification!==undefined&&!proof(verification))throw Error('Missing verification')
  return post({companyId,tenantId,residentId,phone,sender,contactVersion,sessionHash,source,
   role:manager?'Property Manager':'Tenant',...(manager?{managerId:s.managerId}:{}),phoneVerified:!!verification,
   ...(disable?{}:{assignmentId,senderVersion}),verification,issuedAt:Date.now(),nonce:C.randomUUID(),input})
 }
}
// A manager lookup cannot create, enable, or withdraw a resident preference.
function lookupCare({privateKey,send=fetch}){
 const post=client(privateKey,send)
 return async s=>{
  if(s?.role!=='Property Manager'||s.managerId===s.residentId||!uuid(s.managerId)||s.phoneVerified!==true||
     s.source!=='app_tenant_profile'||!proof(s.verification)||
     !identity({...s,role:'Tenant',authorized:true,residentActive:true,sessionActive:true}))throw Error('Invalid lookup')
  const {status,body}=await post(s,{action:'LOOKUP'},true)
  if(status!==200||!exact(body,'evidence'))throw Error('Evidence unavailable')
  const e=body.evidence
  if(e===null)return null
  if(!exact(e,'verifiedPhoneId consentReceiptId validUntil')||!uuid(e.consentReceiptId)||
     e.verifiedPhoneId!==s.verification.verifiedPhoneId||!Number.isSafeInteger(e.validUntil)||
     e.validUntil<=Date.now()||e.validUntil>s.verification.validUntil)throw Error('Invalid evidence')
  return e
 }
}
// Resolve from the signed-in resident, never mobile identity fields. LOOKUP is server-only.
function residentCare({resolve,privateKey,send=fetch}){
 const post=client(privateKey,send)
 return async function request(session,input){
  if(!valid(input))return {status:400,body:{error:'INVALID'}}
  const denied={status:403,body:{error:'DENIED'}}
  try{
   const s=await resolve(session,input.action)
   if(!identity(s)||input.action==='ENABLE'&&(s.phoneVerified!==true||!proof(s.verification)))return denied
   const {status,body:b}=await post(s,input)
   if([400,403,409].includes(status)&&exact(b,'error')&&
     ['INVALID','DENIED','UNBOUND','STALE','CONFLICT','REPLAY','SMS_SUPPRESSED'].includes(b.error))
    return {status,body:{error:b.error}}
   if(status===200&&exact(b,'selected suppressed revision sendAllowed reason version token wording phoneSuffix terms privacy')&&
     b.sendAllowed===false&&typeof b.selected==='boolean'&&typeof b.suppressed==='boolean'&&
     Number.isSafeInteger(b.revision)&&b.revision>=0&&b.version===version&&
     typeof b.wording==='string'&&b.wording.includes(s.sender)&&b.wording.length<=1500&&
     typeof b.token==='string'&&/^[0-9]{13}[.][a-f0-9]{64}$/.test(b.token)&&
     b.phoneSuffix===s.phone.slice(-4)&&['SMS_SUPPRESSED','CAMPAIGN_PENDING'].includes(b.reason)&&
     b.terms===origin+'/sms-terms/'&&b.privacy===origin+'/privacy-policy/'){
    const fresh=await resolve(session,input.action)
    if(!identity(fresh)||['companyId','tenantId','residentId','contactVersion','phone','sender','sessionHash','source','assignmentId','senderVersion']
       .some(k=>s[k]!==fresh[k]))return denied
    if(input.action!=='DISABLE'&&(s.phoneVerified!==fresh.phoneVerified||s.phoneVerified===true&&
       (!proof(fresh.verification)||s.verification?.verifiedPhoneId!==fresh.verification.verifiedPhoneId||
        s.verification?.leaseId!==fresh.verification.leaseId)))return denied
    return {status,body:b}
   }
  }catch{}
  return {status:503,body:{error:'CONSENT_UNAVAILABLE'}}
 }
}
module.exports={residentCare,lookupCare,bindingCare,identity,valid,signature,path,version,exact,uuid}
