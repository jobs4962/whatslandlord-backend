'use strict';
// One property process, one approved private switch, no external provider client.
// Mount handlers only. The registrar socket and mutual TLS handler stay private.
const {managerHost}=require('./manager-host.cjs');
const {managerSwitch}=require('./manager-switch.cjs');
const {managerProjection}=require('./manager-projection.cjs');
const {requireLine:check,current,uuid}=require('./manager-line.cjs');

async function businessCalling(options){
 const {resolveBinding,findInstallation,admit,retire,sessions,communicationsQuery,installationAttested,
  switchDirectory,mediaReady}=options;
 check([resolveBinding,findInstallation,admit,retire,communicationsQuery,installationAttested,
  mediaReady].every(v=>typeof v==='function'));
 const {assigned,projection}=managerProjection(communicationsQuery);
 let host;
 const active=async s=>s.exp*1000>Date.now()&&await sessions.isPropertySessionActive(s)===true;
 async function scoped(s){
  check(await active(s));
  const raw=await resolveBinding(s);
  check(raw?.companyLinkApproved===true&&raw.sessionActive===true&&raw.primaryManager===true&&
    raw.roleId===s.roleId&&raw.email===s.email&&raw.propertySessionId===s.sessionId);
  const row=await assigned(s,raw);
  check(await active(s));
  return row;
 }
 // First registration following XML requires the installation monitor to report
 // the single intended account and no unrelated account in the managed container.
 async function verified(s){
  const a=await scoped(s);
  if(!a.approvedDevice)return a;
  check(uuid(a.installationId)&&a.exclusiveCallingProfile===true&&a.managedTransport===true);
  const attestation=await installationAttested(a);
  check(attestation?.current===true&&attestation.installationId===a.installationId&&
    attestation.deviceKey===a.deviceKey&&attestation.profilePeerSha256===a.profilePeerSha256&&
    attestation.exclusive===true&&Number.isSafeInteger(attestation.expires)&&attestation.expires>Date.now());
  const expires=Math.min(a.expires,attestation.expires);
  if(attestation.state==='EMPTY')return {...a,profileState:'EMPTY',expires};
  check(attestation.state==='BOUND'&&attestation.deviceId===a.deviceId&&attestation.credentialId===a.credentialId&&
    attestation.credentialVersion===a.credentialVersion&&host.wasDelivered(a));
  return {...a,profileState:'BOUND',expires};
 }
 const sw=managerSwitch({admit,async resolveRegistered(sipUsername){
  const installations=await findInstallation(sipUsername);
  check(Array.isArray(installations)&&installations.length===1);
  const session=installations[0];
  const a=await verified(session);
  const row=await current(async()=>a,session,a.deviceKey);
  check(row.profileState==='BOUND'&&host.wasDelivered(row));
  const sub=await projection(row);
  check(sub.eligible===true&&sub.sipUsername===sipUsername&&sub.transport==='tls'&&
    sub.domain===row.sipDomain&&sub.credentialVersion===row.credentialVersion&&await active(session));
  const ready=row.outboundAllowed===true&&await mediaReady(row)===true;
  // Never include the subscriber digest, service tokens or owner bearer.
  const {ownerAccessToken,ha1,wrappedPassword,...binding}=row;
  return {session,binding:{...binding,sipUsername,eligible:true,outboundAllowed:ready}};
 }});
 host=await managerHost({...options,resolveBinding:verified,projection,
  authenticateInvite:sw.authenticateInvite,readRegistration:sw.readRegistration,
  retire:async r=>{sw.revoke(r.propertySessionId);return await retire(r)===true}});
 const close=await sw.attach(switchDirectory,host.routeInvite);
 return Object.freeze({handlers:host.handlers,profile:host.profile,close,assigned:scoped});
}
module.exports={businessCalling};
