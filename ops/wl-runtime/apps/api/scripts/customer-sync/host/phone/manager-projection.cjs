'use strict';
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const {requireLine:check,uuid}=require('./manager-line.cjs');
const assignment=readFileSync(join(__dirname,'manager-assignment.sql'),'utf8');
const digest=s=>createHash('sha256').update(s).digest('hex');
const hash=(...p)=>digest(JSON.stringify(p));
// Within the restricted communications service only. Do not give a property
// principal SQL access to subscriber data. No data is sent to logging middleware.
function managerProjection(query){
 async function assigned(s,b){
   check(s.isPrimary===true&&s.roleName==='Property Manager'&&s.userId===b.userId&&
     s.companyId===b.companyId&&s.sessionId===b.propertySessionId&&uuid(b.sessionId)&&
     typeof b.ownerAccessToken==='string'&&b.ownerAccessToken.length>0);
   const {rows}=await query(assignment,[s.companyId,s.userId,b.sessionId,digest(b.ownerAccessToken)]);
   check(rows.length===1);
   const row=rows[0];
   check(row.organizationId===b.organizationId&&row.communicationsUserId===b.communicationsUserId&&
    row.companyId===s.companyId&&row.userId===s.userId&&row.sessionId===b.sessionId&&
    uuid(row.orderId)&&uuid(row.phoneNumberId)&&uuid(row.endpointId));
   const expires=Math.min(new Date(row.validUntil).getTime(),b.expires,s.exp*1000);
   check(expires>Date.now());
   return Object.freeze({...b,...row,expires,ownsActiveNumber:true,callerIdAuthorized:true});
 }
 async function projection(a){
   check(a.approvedDevice===true&&a.exclusiveCallingProfile===true&&a.ownsDevice===true);
   const params=[a.organizationId,a.communicationsUserId,a.sessionId,a.phoneNumberId,a.endpointId,
    a.deviceId,a.deviceKey,a.credentialId,a.credentialVersion,a.orderId];
   const {rows}=await query(`SELECT e."sipUsername",e."extensionNumber",r.detail->>'runtimeKey' AS runtime,
     r.detail->>'binding' AS binding,k.domain,k.ha1,c.realm,o.detail->>'policy' AS policy
     FROM "TelephonyEndpoint" e
     JOIN "TelephonyDevice" d ON d."organizationId"=e."organizationId" AND d."userId"=e."userId"
       AND d.id=$6::uuid AND d."deviceKey"=$7 AND d.status='ACTIVE' AND d.platform='ANDROID'
     JOIN "TelephonyCredential" c ON c."endpointId"=e.id AND c."organizationId"=e."organizationId"
       AND c."userId"=e."userId" AND c."issuedForSessionId"=$3::uuid AND c.id=$8::uuid AND c."credentialVersion"=$9
     JOIN "Session" s ON s.id=c."issuedForSessionId" AND s."userId"=e."userId"
       AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp()
     JOIN "CommunicationReceipt" r ON r."organizationId"=e."organizationId" AND r.source='SIP_DEVICE'
       AND r.status='ACTIVE' AND r.detail->>'credential'=c.id::text AND r.detail->>'sessionId'=s.id::text
       AND r.detail->>'deviceId'=d.id::text AND r.detail->>'version'=c."credentialVersion"::text
     JOIN "CommunicationReceipt" o ON o."organizationId"=e."organizationId" AND o.source='NUMBER_ORDER_V1'
       AND o.status IN ('CONFIGURED','PARTIAL') AND o.detail->>'numberId'=$4 AND o.detail->>'requestId'=$10
     JOIN "TelephonyAppliedEndpoint" t ON t."endpointId"=e.id AND t."organizationId"=e."organizationId"
       AND t."objectId"=e."sipUsername" AND t."runtimeKind"='KAMAILIO' AND t."runtimeKey"=r.detail->>'runtimeKey'
       AND t."credentialVersion"=c."credentialVersion"
     JOIN kamailio_subscriber k ON k.endpoint_id=e.id AND k.organization_id=e."organizationId"
       AND k.username=e."sipUsername" AND k.domain=r.detail->>'domain' AND k.enabled
       AND k.credential_version=c."credentialVersion" AND k.ha1=c."md5Credential"
     WHERE e.id=$5::uuid AND e."organizationId"=$1::uuid AND e."userId"=$2::uuid AND e.status='ACTIVE' LIMIT 2`,params);
   check(rows.length===1);
   const r=rows[0];
   check(r.domain===a.sipDomain&&r.extensionNumber===a.extension&&r.binding===hash(a.organizationId,
    a.communicationsUserId,a.companyId,a.userId,a.sessionId,a.appSessionRef,a.deviceId,a.deviceKey,
    a.endpointId,r.sipUsername,a.phoneNumberId,r.policy,hash(r.domain,r.runtime)));
   return {organizationId:a.organizationId,communicationsUserId:a.communicationsUserId,sessionId:a.sessionId,
    phoneNumberId:a.phoneNumberId,deviceId:a.deviceId,endpointId:a.endpointId,credentialVersion:a.credentialVersion,
    credentialId:a.credentialId,extension:a.extension,sipUsername:r.sipUsername,realm:r.realm,domain:r.domain,
    ha1:r.ha1,transport:'tls',eligible:true};
 }
 return Object.freeze({assigned,projection});
}
module.exports={managerProjection};
