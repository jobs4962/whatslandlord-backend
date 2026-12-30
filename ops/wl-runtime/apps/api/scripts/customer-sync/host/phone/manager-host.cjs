'use strict';
const {managerLineHandler,requireLine:check,uuid,current,registration}=require('./manager-line.cjs');
const {managerProfile}=require('./manager-profile.cjs');
const {managerDial}=require('./manager-dial.cjs');
const {managerHistory}=require('./manager-history.cjs');
// Load this module from the trusted property process. No operator URL, signing
// material, device approval or switch metadata comes from an HTTP body.
async function managerHost(d){
 const {journal,key,sessions,prisma,computeCompanySubscriptionState,resolveBinding,resolveLogout,
  ownerOrigin,enrollmentOrigin,credentialForCompany,readRegistration,projection,lookupPeer,
  verifyContact,authenticateInvite,retire,fetchImpl=fetch}=d;
 for(const method of [resolveBinding,resolveLogout,credentialForCompany,readRegistration,projection,lookupPeer,
   verifyContact,authenticateInvite,retire,computeCompanySubscriptionState,sessions.isPropertySessionActive,
   sessions.revokePropertySession,sessions.completePropertyRevocation])check(typeof method==='function');
 for(const name of [ownerOrigin,enrollmentOrigin]){
   const url=new URL(name);
   check(url.protocol==='https:'&&url.origin===name);
 }
 const {callingSetup}=await import('../../../../../../docs/integration-examples/whatslandlord/phone-20261229/calling-setup.mjs');
 const {createDeviceRegistration}=await import('../../../../../../docs/integration-examples/whatslandlord/phone-20261229/owner-device.mjs');
 const checkSession=async s=>Number.isSafeInteger(s?.exp)&&s.exp*1000>Date.now()&&
   await sessions.isPropertySessionActive(s)===true;
 async function authority(s){
   check(await checkSession(s));
   const a=await resolveBinding(s);
   check(a?.propertySessionId===s.sessionId&&a.userId===s.userId&&a.companyId===s.companyId&&
     a.roleId===s.roleId&&a.email===s.email&&a.primaryManager===true&&a.sessionActive===true&&
     s.isPrimary===true&&s.roleName==='Property Manager'&&await checkSession(s));
   return a;
 }
 const authorize=async s=>{
   const a=await authority(s);
   return current(async()=>a,s,a.deviceKey);
 };
 const register=createDeviceRegistration({ownerOrigin,authorize,fetchImpl});
 // Pass only the fixed R5 request to the private enrollment proxy. Never
 // fall back to the public example URL or the owner API on error.
 const setup=callingSetup({authorize,credentialForCompany,fetchImpl:(_,opts)=>
   fetchImpl(enrollmentOrigin+'/integrations/whatslandlord/numbers/setup',opts)});
 async function revokeSession(s){
   const row=await resolveLogout(s);
   check(uuid(s.sessionId)&&row?.propertySessionId===s.sessionId&&row.userId===s.userId&&
     row.companyId===s.companyId&&row.roleId===s.roleId&&row.state==='REVOKING');
   // A definitive absence must be proven by the binding store, never a lookup error.
   if(row.neverLinked===true&&row.sessionId==null)return true;
   check(uuid(row.sessionId)&&uuid(row.communicationsUserId)&&uuid(row.organizationId));
   return await retire(row)===true;
 }
 const profiles=managerProfile({journal,key,authority,register,setup,projection,lookupPeer,
   revokeSession:async s=>await sessions.revokePropertySession(s)===true&&
    await revokeSession(s)&&await sessions.completePropertyRevocation(s)===true});
 const history=managerHistory({authorize:authority,ownerOrigin,fetchImpl});
 const line=managerLineHandler({authority,readLine:readRegistration});
 async function live(s){
   const a=await authorize(s);
   const r=await readRegistration(s,a.deviceId);
   check(registration(a,r));
   return {...a,expires:Math.min(a.expires,r.expires,s.exp*1000),registered:true,outboundReady:true,transport:'tls'};
 }
 const dial=managerDial({journal,key,authenticateInvite,
  contactDeps:{prisma,computeCompanySubscriptionState,isSessionActive:checkSession},
  deviceAuthority:async(contact,s)=>{
    const c=await verifyContact(s,contact);
    const a=await live(s);
    check(c?.companyId===s.companyId&&c.userId===s.userId&&c.contactType===contact.contactType&&
      c.contactId===contact.contactId&&Number.isSafeInteger(c.expires)&&c.expires>Date.now());
    return {...a,contactType:c.contactType,contactId:c.contactId,verifiedDestination:c.verifiedDestination,
     leaseId:c.leaseId,phoneVerified:c.phoneVerified,consentCurrent:c.consentCurrent,
     activeResident:c.activeResident,contactAllowed:c.contactAllowed,suppressed:c.suppressed,
     expires:Math.min(a.expires,c.expires)};
  },
  reserve:async(s,org,input,grant)=>{
    const a=await live(s);
    check(a.organizationId===org&&a.phoneNumberId===input.callerIdentityPhoneNumberId&&
      a.businessE164===grant.callerId&&a.communicationsUserId===grant.initiatedByUserId&&
      a.endpointId===grant.fromEndpointId&&a.outboundAllowed===true&&
      typeof a.ownerAccessToken==='string'&&/^[!-~]{1,16384}$/.test(a.ownerAccessToken));
    const url=ownerOrigin+'/api/v1/organizations/'+org+'/telephony/calls/outbound';
    const r=await fetchImpl(url,{method:'POST',body:JSON.stringify(input),redirect:'error',cache:'no-store',
     signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+a.ownerAccessToken,'Content-Type':'application/json'}});
    if(!r.ok){await r.body?.cancel();throw Error('CALL_RECONCILIATION_REQUIRED')}
    const call=await r.json();
    check(await checkSession(s));
    return call;
  }});
 return Object.freeze({handlers:Object.freeze({checkSession,history,line,setup:profiles.setup,logout:profiles.logout,
   contact:dial.contactHandler,confirm:dial.confirmHandler,revokeSession}),
   profile:profiles.profile,routeInvite:dial.routeInvite,wasDelivered:profiles.wasDelivered});
}
module.exports={managerHost};
