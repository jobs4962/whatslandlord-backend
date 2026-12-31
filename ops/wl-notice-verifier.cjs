'use strict';
// v2.1 server-only. Never accept a device-supplied identity, phone, sender, campaign or consent source.
const {bindingCare,residentCare,uuid}=require('./resident-care.cjs')
const {signingKey}=require('./wl-assigned-sms.cjs')
const {resolveResident}=require('./wl-sms-contacts.cjs')
const valid=(x,tag)=>typeof x==='string'&&x.length===34&&x.startsWith(tag)&&/^[a-f0-9]{32}$/i.test(x.slice(2))
const {clear,scopeHash}=require('./wl-notice-veto.cjs')
const contains=(list,keyword)=>Array.isArray(list)&&list.length>0&&list.every(k=>typeof k==='string'&&k.length>0)&&list.includes(keyword)
const suffix=': You opted in to recurring account, lease and invoice texts. Frequency varies. Msg & data rates may apply. Reply HELP for help or STOP to opt out.'
// A property rule is private operator configuration. Neither sender pool
// membership nor a carrier MIXED code establishes the approved purposes.
function reviewedUseCase(rule){
 if(rule.useCase===undefined||rule.useCase==='ACCOUNT_NOTIFICATION'){
  return rule.reviewedPurposes===undefined&&rule.eventCampaign===undefined?'ACCOUNT_NOTIFICATION':null
 }
 if(rule.useCase!=='MIXED'&&rule.useCase!=='LOW_VOLUME')return null
 const purposes=rule.reviewedPurposes
 if(!Array.isArray(purposes)||purposes.length!==2||
    purposes[0]!=='ACCOUNT_NOTIFICATION'||purposes[1]!=='CUSTOMER_CARE'||
    !valid(rule.eventCampaign,'CM')||rule.eventCampaign!==rule.campaignSid||
    !uuid(rule.companyId)||!uuid(rule.assignmentId)||!uuid(rule.senderVersion)||
    rule.noticeScope!==true||rule.keywordOwner!=='TWILIO')return null
 // sender_for may qualify the registered display name with the line suffix.
 if(typeof rule.from!=='string'||typeof rule.sender!=='string'||rule.sender.trim()!==rule.sender||
    !/^[\p{L}\p{N} .&'’(),-]{2,100}$/u.test(rule.sender)||!/[\p{L}]/u.test(rule.sender)||
    (rule.displayName!==rule.sender&&rule.displayName!==rule.sender+' (line '+rule.from.slice(-4)+')')||
    rule.confirmationBody!==rule.sender+suffix)return null
 return rule.useCase
}
async function campaign(rule,env,request){
 const expected=reviewedUseCase(rule)
 if(!expected)return false
 const {accountSid:ac,serviceSid:mg,campaignSid:cm,brandSid:bn,phoneSid:pn,from}=rule
 if(!valid(ac,'AC')||!valid(mg,'MG')||!valid(cm,'CM')||!valid(rule.usa2pSid,'QE')||typeof rule.campaignId!=='string'||!/^[A-Za-z0-9_-]{3,64}$/.test(rule.campaignId)||!valid(bn,'BN')||!valid(pn,'PN')||
    ac!==env.TWILIO_ACCOUNT_SID||!env.TWILIO_AUTH_TOKEN||
    !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(from))return false
 const auth='Basic '+Buffer.from(ac+':'+env.TWILIO_AUTH_TOKEN).toString('base64')
 async function get(s){
  const response=await request('https://messaging.twilio.com/v1/Services/'+mg+s,{
   method:'GET',redirect:'error',headers:{Authorization:auth},signal:AbortSignal.timeout(4500)})
  if(response.status!==200)throw Error('Notice readback failed')
  return response.json()
 }
 const [pool,reg]=await Promise.all([get('/PhoneNumbers/'+pn),get('/Compliance/Usa2p')])
 const c=reg?.compliance?.[0]
 return pool?.sid===pn&&pool.account_sid===ac&&pool.service_sid===mg&&pool.phone_number===from&&
   reg?.compliance?.length===1&&!reg.meta?.next_page_url&&c.account_sid===ac&&c.messaging_service_sid===mg&&
   c.sid===rule.usa2pSid&&c.mock===false&&c.campaign_id===rule.campaignId&&c.brand_registration_sid===bn&&c.campaign_status==='VERIFIED'&&
   c.us_app_to_person_usecase===expected&&contains(c.opt_out_keywords,'STOP')&&contains(c.help_keywords,'HELP')
}
function makeVerifier({prisma,isPropertySessionActive,user,send=fetch,read=fetch,env=process.env,privateKey}){
 return async receipt=>{
  // Signup has no authenticated tenant or phone ownership receipt. Preserve the
  // preference and require independent evidence. Never turn an old save into a new opt-in.
  if(!user||receipt.origin!=='app_tenant_profile'||receipt.purpose!=='ACCOUNT_NOTIFICATION'||
     receipt.companyId!==user.companyId||user.roleName!=='Tenant'||!uuid(user.sid)||
     receipt.recordedAt>Date.now()||Date.now()-receipt.recordedAt>90000)return null
  const snapshot=env.WL_NOTICE_PROGRAMS||'[]'
  const rules=JSON.parse(snapshot)
  if(!Array.isArray(rules))return null
  const hits=rules.filter(p=>p.companyId===receipt.companyId)
  const p=hits[0]
  if(hits.length!==1||p.keywordOwner!=='TWILIO'||p.noticeScope!==true||
    !uuid(p.assignmentId)||!uuid(p.senderVersion)||!Number.isSafeInteger(p.approvedAt)||p.approvedAt<=0||
    p.approvedAt>receipt.recordedAt||!Number.isSafeInteger(p.reviewUntil)||p.reviewUntil<=Date.now()||
    p.from===receipt.phone||p.confirmationBody!==p.sender+suffix)return null
  const key=privateKey||signingKey()
  const binding=bindingCare({privateKey:key,send})
  let subject
  const resolve=async actor=>{
   const s=await resolveResident(prisma,isPropertySessionActive,actor,binding,'READ')
   if(!s?.phoneVerified||!s.verification||s.companyId!==receipt.companyId||s.tenantId!==receipt.tenantId||
      s.phone!==receipt.phone||s.residentId!==user.userId||s.assignmentId!==p.assignmentId||
      s.senderVersion!==p.senderVersion||s.sender!==p.displayName||s.verification.leaseId!==s.leaseId||
      s.verification.validUntil<=Date.now())return null
   subject=s
   return s
  }
  if(!await resolve(user)||!await campaign(p,env,read))return null
  // READ reports support availability, not the carrier program. Keep its
  // signed response checks and the separate notice veto. Never use selected
  // to grant or deny notifications. The current clear state is CAMPAIGN_PENDING.
  const response=await residentCare({privateKey:key,send,resolve})(user,{action:'READ'})
  if(response.status!==200||response.body.suppressed!==false||response.body.reason!=='CAMPAIGN_PENDING')return null
  if(!await clear(subject,p,key,send,receipt))return null
  const digest=scopeHash({...subject,verifiedPhoneId:subject.verification.verifiedPhoneId},p)
  const expires=Math.min(p.reviewUntil,subject.verification.validUntil,user.exp*1000,receipt.recordedAt+90000,Date.now()+5000)
  if(!Number.isSafeInteger(expires)||expires<=Date.now()||snapshot!==env.WL_NOTICE_PROGRAMS||
     !await isPropertySessionActive({...user,sessionId:user.sid},'Tenant'))return null
  const {from,accountSid,serviceSid,campaignSid,brandSid,sender,confirmationBody,keywordOwner}=p
  return {...receipt,scopeHash:digest,program:JSON.stringify(p),phoneVerified:true,ownershipActive:true,suppressed:false,approved:true,registration:'REGISTERED',
    noticeScope:true,keywordOwner,expires,from,accountSid,serviceSid,campaignSid,brandSid,sender,confirmationBody}
 }
}
module.exports={makeVerifier,campaign}
