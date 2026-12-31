'use strict';
const {signingKey,phone:normalize}=require('./wl-assigned-sms.cjs');
const {uuid}=require('./resident-care.cjs');
const {campaign}=require('./wl-notice-verifier.cjs');
const {scopeHash,clear}=require('./wl-notice-veto.cjs');
// A background notice is not an authenticated resident action. Resolve
// ownership from the original verified contact, without borrowing a session.
async function eligible(db,company,tenant,phone,p){
 const rows=await db.$queryRawUnsafe(`
 SELECT c.tenantId,c.companyId,c.residentId,c.contactVersion,c.phone,c.leaseId,c.sender,
 c.assignmentId,c.senderVersion,t.phone AS currentPhone,v.verifiedPhoneId,v.validUntil,v.verifiedAt,
 l.endDate,un.unitNumber,pr.id AS property,un.id AS unit
 FROM wl_sms_contacts c
 JOIN tenants t ON t.id=c.tenantId AND t.companyId=c.companyId AND t.status='Active' AND t.smsOptIn=1
 JOIN users u ON u.id=c.residentId AND u.email=t.email AND u.companyId=c.companyId AND u.status='Active'
 JOIN roles r ON r.id=u.roleId AND r.name='Tenant'
 JOIN companies co ON co.id=c.companyId AND co.status='Active'
 JOIN wl_sms_verified_phones v ON v.contactVersion=c.contactVersion AND v.residentId=c.residentId
  AND v.companyId=c.companyId AND v.tenantId=t.id AND v.phone=c.phone AND v.leaseId=c.leaseId AND v.revokedAt IS NULL
 JOIN leases l ON l.tenantId=t.id AND l.companyId=t.companyId AND l.status='Active'
  AND l.startDate<=UTC_TIMESTAMP(3) AND l.endDate>UTC_TIMESTAMP(3)
 JOIN units un ON un.id=l.unitId AND un.id=t.unitId AND un.propertyId=l.propertyId AND un.status IN ('Occupied','UnderMaintenance')
 JOIN properties pr ON pr.id=l.propertyId AND pr.companyId=t.companyId AND pr.status='Active'
 WHERE c.companyId=? AND c.tenantId=? AND c.invalidated=FALSE AND l.id=c.leaseId
 AND NOT EXISTS(SELECT 1 FROM leases d WHERE d.companyId=t.companyId AND d.tenantId=t.id AND d.id<>l.id
   AND d.status='Active' AND d.startDate<=UTC_TIMESTAMP(3) AND d.endDate>UTC_TIMESTAMP(3))
 AND NOT EXISTS(SELECT 1 FROM restore_bin b WHERE (b.companyId=c.companyId OR b.companyId IS NULL)
  AND b.entityId IN (t.id,u.id,l.id,pr.id,un.id))
 AND NOT EXISTS(SELECT 1 FROM tenants t2 WHERE t2.companyId=t.companyId AND t2.id<>t.id AND t2.status='Active'
  AND REGEXP_REPLACE(t2.phone,'[^0-9]','') IN (?,?)) LIMIT 2`,company,tenant,phone.slice(1),phone.slice(2));
 const s=rows[0],now=Date.now();
 if(rows.length!==1||s.companyId!==company||s.tenantId!==tenant||s.phone!==phone||normalize(s.currentPhone)!==phone||
    s.sender!==p.displayName||s.assignmentId!==p.assignmentId||s.senderVersion!==p.senderVersion||
    !(Number(s.verifiedAt)>0&&Number(s.verifiedAt)<=now&&Number(s.validUntil)>now)||!(+s.endDate>now))return null;
 const history=await db.$queryRawUnsafe(`SELECT a.id,a.companyId,a.action,a.phoneNumber,a.createdAt,a.consentSource,
 a.disclosureVersion,n.scopeHash,n.state,n.messageSid,n.recordedAt
 FROM sms_consent_logs a LEFT JOIN wl_notice_confirmations n
 ON n.consentId=a.id AND n.companyId=a.companyId AND n.tenantId=a.tenantId
 WHERE a.tenantId=? ORDER BY a.createdAt DESC LIMIT 2`,tenant);
 const h=history[0];
 if(!h||h.companyId!==company||h.action!=='OPT_IN'||h.consentSource!=='app_tenant_profile'||h.disclosureVersion!=='v1.0'||
   normalize(h.phoneNumber)!==phone||h.state!=='ACCEPTED'||!/^SM[0-9a-f]{32}$/i.test(h.messageSid)||
   h.scopeHash!==scopeHash(s,p)||+h.recordedAt!==+h.createdAt||+h.createdAt<Number(s.verifiedAt)||
   +h.createdAt>now||history[1]&&+history[1].createdAt>=+h.createdAt)return null;
 return {...s,consentId:h.id,recordedAt:+h.recordedAt,sid:h.messageSid};
}
async function allowRecurring({prisma,companyId,tenantId,phone,leaseId,env=process.env,request=fetch}){
 try{
  if(env.WL_NOTICE_CONFIRMATIONS_ENABLED!=='true'||!uuid(companyId)||!uuid(tenantId))return null;
  phone=normalize(phone);
  if(!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(phone))return null;
  const snapshot=env.WL_NOTICE_PROGRAMS;
  const hits=JSON.parse(snapshot).filter(p=>p.companyId===companyId),p=hits[0];
  if(hits.length!==1||p.keywordOwner!=='TWILIO'||p.noticeScope!==true||p.from===phone||
     !Number.isSafeInteger(p.approvedAt)||p.approvedAt<=0||p.approvedAt>Date.now()||
     !Number.isSafeInteger(p.reviewUntil)||p.reviewUntil<=Date.now())return null;
  const s=await eligible(prisma,companyId,tenantId,phone,p);
  if(!s||(leaseId!==undefined&&leaseId!==s.leaseId)||!await campaign(p,env,request))return null;
  const header='Basic '+Buffer.from(p.accountSid+':'+env.TWILIO_AUTH_TOKEN).toString('base64');
  const r=await request('https://api.twilio.com/2010-04-01/Accounts/'+p.accountSid+'/Messages/'+s.sid+'.json',{
    method:'GET',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(3500),headers:{Authorization:header}});
  if(r.status!==200)return null;
  const m=await r.json();
  if(m.sid!==s.sid||m.account_sid!==p.accountSid||m.status!=='delivered'||m.from!==p.from||m.to!==phone||
    m.direction!=='outbound-api'||m.messaging_service_sid&&m.messaging_service_sid!==p.serviceSid)return null;
  if(!await clear(s,p,signingKey(),request,s))return null;
  const expires=Math.min(p.reviewUntil,+s.endDate,Number(s.validUntil),Date.now()+3500);
  const current=await eligible(prisma,companyId,tenantId,phone,p);
  if(current?.consentId!==s.consentId||current.recordedAt!==s.recordedAt||current.sid!==s.sid||snapshot!==env.WL_NOTICE_PROGRAMS||expires<=Date.now())return null;
  return {from:p.from,accountSid:p.accountSid,program:JSON.stringify(p),expires,kind:'notice',recipient:phone};
 }catch{return null}
}
module.exports={allowRecurring};
