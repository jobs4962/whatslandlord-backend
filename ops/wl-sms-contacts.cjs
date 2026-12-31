'use strict';
// Server only. Neither a tenant phone edit nor a manager assertion verifies ownership.
const {createHash,randomUUID}=require('node:crypto');
const {identity,uuid,exact,residentCare,lookupCare,bindingCare}=require('./resident-care.cjs');
const {currentLease,phone,signingKey}=require('./wl-assigned-sms.cjs');
const transaction={isolationLevel:'RepeatableRead',maxWait:2000,timeout:4000};
const senderName=s=>typeof s==='string'&&s.trim()===s&&/^[\p{L}\p{N} .&'’(),-]{2,100}$/u.test(s);
const mobile=n=>typeof n==='string'&&/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(n);
const hash=text=>createHash('sha256').update(text).digest('hex');
const flag=v=>v===true||v===1||v===1n;
const same=(a,b,keys)=>keys.every(k=>a[k]===b[k]);
const contactKeys=['companyId','tenantId','residentId','phone','leaseId','senderVersion','assignmentId','sender'];
const reject=()=>{throw Error('Invalid SMS binding');};

// A manager only reads a current binding. A resident may initialize a display
// context or rotate an obsolete one. That never grants a verification or consent.
async function contact(tx,{companyId,tenantId,residentId,phone,leaseId},expires,resident,business){
 if(!business){
  // A signed, unbound result is authoritative. Do not treat transport errors
  // as ownership changes or fall back to a previously authorized sender.
  if(resident)await tx.$executeRaw`UPDATE wl_sms_contacts SET invalidated=TRUE
    WHERE companyId=${companyId} AND tenantId=${tenantId} AND residentId=${residentId}`;
  return null;
 }
 const {sender,senderVersion,assignmentId}=business;
 const scope={companyId,tenantId,residentId,phone,leaseId,senderVersion,assignmentId,sender};
 if(resident){
  await tx.$executeRaw`INSERT INTO wl_sms_contacts(companyId,tenantId,residentId,phone,leaseId,senderVersion,assignmentId,sender,contactVersion)
    VALUES(${companyId},${tenantId},${residentId},${phone},${leaseId},${senderVersion},${assignmentId},${sender},${randomUUID()})
    ON DUPLICATE KEY UPDATE tenantId=tenantId`;
 }
 const [row]=await tx.$queryRaw`SELECT c.companyId,c.tenantId,c.residentId,c.phone,c.leaseId,c.senderVersion,c.assignmentId,c.sender,c.contactVersion,c.invalidated,
    v.verifiedPhoneId,v.verifiedAt,v.validUntil,v.revokedAt FROM wl_sms_contacts c
    LEFT JOIN wl_sms_verified_phones v ON v.contactVersion=c.contactVersion AND v.companyId=c.companyId
      AND v.tenantId=c.tenantId AND v.residentId=c.residentId AND v.phone=c.phone AND v.leaseId=c.leaseId
    WHERE c.tenantId=${tenantId} LIMIT 1`;
 if(!row||!uuid(row.contactVersion))return null;
 const verified=uuid(row.verifiedPhoneId)&&uuid(leaseId)&&row.revokedAt===null&&
   Number.isSafeInteger(Number(row.verifiedAt))&&Number(row.verifiedAt)>0&&Number(row.verifiedAt)<=Date.now()&&
   Number.isSafeInteger(Number(row.validUntil))&&Number(row.validUntil)>Date.now();
 if(!same(row,scope,contactKeys)||flag(row.invalidated)||(row.verifiedPhoneId!==null&&!verified)){
  if(!resident)return null;
  const contactVersion=randomUUID();
  const n=await tx.$executeRaw`UPDATE wl_sms_contacts SET companyId=${companyId},residentId=${residentId},
    phone=${phone},leaseId=${leaseId},senderVersion=${senderVersion},assignmentId=${assignmentId},sender=${sender},contactVersion=${contactVersion},invalidated=FALSE
    WHERE tenantId=${tenantId} AND contactVersion=${row.contactVersion}`;
  if(n!==1)reject();
  return {contactVersion,sender,assignmentId,senderVersion,phoneVerified:false};
 }
 return {contactVersion:row.contactVersion,sender,assignmentId,senderVersion,phoneVerified:verified,...(verified?
   {verification:{leaseId,verifiedPhoneId:row.verifiedPhoneId,validUntil:Math.min(expires,Number(row.validUntil))}}:{})};
}

async function resolveResident(prisma,isPropertySessionActive,user,binding,action,supportGrant=false){
 if(user?.roleName!=='Tenant'||user.isPrimary!==false||![user.userId,user.roleId,user.sid,user.companyId].every(uuid)||
    typeof user.email!=='string'||!Number.isSafeInteger(user.exp)||user.exp*1000<=Date.now())return null;
 const a={...user,sessionId:user.sid};
 if(!await isPropertySessionActive(a,'Tenant'))return null;
 const resolved=await prisma.$transaction(async tx=>{
  const rows=await tx.$queryRaw`SELECT t.id AS tenantId,t.phone,u.id AS residentId,u.companyId
    FROM users u JOIN roles r ON r.id=u.roleId AND r.name='Tenant'
    JOIN companies co ON co.id=u.companyId AND co.status='Active'
    JOIN tenants t ON t.companyId=u.companyId AND t.email=u.email AND t.status='Active'
    WHERE u.id=${a.userId} AND u.companyId=${a.companyId} AND u.email=${a.email} AND u.roleId=${a.roleId}
      AND u.status='Active' AND NOT EXISTS (SELECT 1 FROM restore_bin b WHERE b.entityId IN (t.id,u.id)
        AND (b.companyId=t.companyId OR b.companyId IS NULL)) LIMIT 2`;
  const t=rows[0];
  const number=phone(t?.phone);
  if(rows.length!==1||!uuid(t.tenantId)||t.residentId!==a.userId||t.companyId!==a.companyId)return null;
  const subject={companyId:t.companyId,tenantId:t.tenantId,residentId:t.residentId,role:'Tenant',sessionHash:hash(a.sessionId)};
  const auth={...subject,sessionActive:true,residentActive:true,authorized:true,source:'app_tenant_profile'};
  if(action==='DISABLE'){
   // Only withdrawal may use an earlier contact. No assignment, phone proof,
   // lease, name or recipient comes from mobile. Never expose the raw contact.
   const prior=await tx.$queryRaw`SELECT contactVersion,sender,phone FROM wl_sms_contacts
    WHERE companyId=${t.companyId} AND tenantId=${t.tenantId} AND residentId=${t.residentId} LIMIT 2`;
   if(prior.length!==1||!uuid(prior[0].contactVersion)||!senderName(prior[0].sender)||!mobile(prior[0].phone))return null;
   return {...auth,contactVersion:prior[0].contactVersion,sender:prior[0].sender,phone:prior[0].phone,phoneVerified:false};
  }
  if(!mobile(number))return null;
  const owners=await tx.$queryRaw`SELECT id FROM tenants WHERE companyId=${a.companyId} AND status='Active'
    AND REGEXP_REPLACE(phone,'[^0-9]','') IN (${number.slice(1)},${number.slice(2)}) LIMIT 2`;
  if(owners.length!==1||owners[0].id!==t.tenantId)return null;
  const lease=await currentLease(tx,a,t.tenantId,t.residentId);
  const scope={...subject,phone:number};
  const business=await binding(subject);
  if(lease&&lease.expires<=Date.now())return null;
  // An authenticated opt-in can outlive its access token. contact() also
  // limits this to the independent phone proof for this exact binding.
  const until=lease&&supportGrant===true
    ?Math.min(lease.leaseEndMs,Date.now()+90*86400000):lease?.expires;
  const proof=await contact(tx,{...scope,leaseId:lease?.leaseId??null},until,true,business);
  if(!proof||(lease&&lease.expires<=Date.now()))return null;
  return {...auth,...scope,...proof,leaseId:lease?.leaseId??null};
 },transaction);
 if(a.exp*1000<=Date.now()||!await isPropertySessionActive(a,'Tenant'))return null;
 return a.exp*1000>Date.now()?resolved:null;
}

function residentRelay({prisma,isPropertySessionActive,send}){
 const privateKey=signingKey(),binding=bindingCare({privateKey,send});
 return residentCare({resolve:(user,action)=>resolveResident(prisma,isPropertySessionActive,user,binding,action,
   action==='READ'||action==='ENABLE'),privateKey,send});
}
function managerEvidence({send}={}){
 const privateKey=signingKey(),binding=bindingCare({privateKey,send}),lookup=lookupCare({privateKey,send});
 return async (tx,scope,{managerId,sessionHash,expires})=>{
  const business=await binding({...scope,managerId,sessionHash,role:'Property Manager'});
  const context=await contact(tx,scope,expires,false,business);
  if(!context?.phoneVerified)return null;
  const {companyId,tenantId,residentId,phone}=scope;
  const evidence=await lookup({companyId,tenantId,residentId,phone,...context,
    managerId,sessionHash,source:'app_tenant_profile',role:'Property Manager'});
  return evidence&&{...scope,...evidence,assignmentId:context.assignmentId,verified:true,consented:true,suppressed:false};
 };
}

// Trusted server only. The caller must retrieve an independently authenticated
// ownership event by reference. No HTTP route takes these fields from a client.
function ownershipRegistry({prisma,isPropertySessionActive,readVerifiedEvent,send}){
 const binding=bindingCare({privateKey:signingKey(),send});
 if(typeof readVerifiedEvent!=='function')reject();
 async function context(user){
  const s=await resolveResident(prisma,isPropertySessionActive,user,binding);
  if(!identity(s)||!uuid(s.leaseId))reject();
  const {companyId,tenantId,residentId,phone,leaseId,contactVersion}=s;
  return Object.freeze({companyId,tenantId,residentId,phone,leaseId,contactVersion});
 }
 async function claim(user,reference){
  const event=await readVerifiedEvent(reference);
  if(!exact(event,'issuer reference verified verifiedAt validUntil companyId tenantId residentId phone leaseId contactVersion')||
    event.verified!==true||event.reference!==reference||typeof reference!=='string'||!reference||reference.length>256||
    typeof event.issuer!=='string'||!/^[a-z0-9.-]{1,100}$/.test(event.issuer)||
    !Number.isSafeInteger(event.verifiedAt)||event.verifiedAt<=0||event.verifiedAt>Date.now()||
    !Number.isSafeInteger(event.validUntil)||event.validUntil<=Date.now())reject();
  const scope=await context(user);
  if(!same(scope,event,Object.keys(scope)))reject();
  const {companyId,tenantId,residentId,phone,leaseId,contactVersion}=scope;
  const digest=hash(JSON.stringify([event.issuer,reference]));
  return prisma.$transaction(async tx=>{
   const [row]=await tx.$queryRaw`SELECT c.contactVersion FROM wl_sms_contacts c
    WHERE c.contactVersion=${contactVersion} AND c.invalidated=FALSE FOR UPDATE`;
   if(!row||row.contactVersion!==contactVersion||event.validUntil<=Date.now())reject();
   const [prior]=await tx.$queryRaw`SELECT verifiedPhoneId,eventHash,contactVersion,revokedAt FROM wl_sms_verified_phones
     WHERE eventHash=${digest} OR contactVersion=${contactVersion} FOR UPDATE`;
   if(prior){
    if(prior.eventHash!==digest||prior.contactVersion!==contactVersion||prior.revokedAt!==null)reject();
    return prior.verifiedPhoneId;
   }
   const id=randomUUID();
   await tx.$executeRaw`INSERT INTO wl_sms_verified_phones(verifiedPhoneId,eventHash,contactVersion,
     companyId,tenantId,residentId,phone,leaseId,verifiedAt,validUntil)
     VALUES(${id},${digest},${contactVersion},${companyId},${tenantId},${residentId},
       ${phone},${leaseId},${event.verifiedAt},${event.validUntil})`;
   return id;
  },transaction);
 }
 async function revoke(verifiedPhoneId){
  if(!uuid(verifiedPhoneId))reject();
  return (await prisma.$executeRaw`UPDATE wl_sms_verified_phones SET revokedAt=${Date.now()}
    WHERE verifiedPhoneId=${verifiedPhoneId} AND revokedAt IS NULL`)===1;
 }
 return Object.freeze({context,claim,revoke});
}
module.exports={ownershipRegistry,residentRelay,managerEvidence,resolveResident};
