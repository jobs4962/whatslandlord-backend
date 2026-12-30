'use strict';
// Private host only. The transport is a protected Unix socket in the trusted
// registrar's service group. Never mount the receiver in the property router.
const net=require('node:net');
const fs=require('node:fs');
const {once}=require('node:events');
const {join}=require('node:path');
const {uuid,requireLine:check}=require('./manager-line.cjs');
const domain='property.whatslandlord.com';
const fields=['organizationId','communicationsUserId','sessionId','deviceId','endpointId',
 'orderId','phoneNumberId','credentialId','installationId','propertySessionId'];
const key=a=>JSON.stringify([...fields.map(k=>a[k]),a.companyId,a.userId,a.deviceKey,
 a.appSessionRef,a.sipUsername,a.businessE164,a.credentialVersion,a.extension]);
const identity=a=>Object.fromEntries([...fields,'credentialVersion'].map(k=>[k,a[k]]));
// resolveRegistered must join the scoped subscriber projection, the current
// owner session and the approved installation before returning a principal.
function managerSwitch({resolveRegistered,admit,clock=Date.now}){
 check(typeof resolveRegistered==='function'&&typeof admit==='function');
 const active=new Map(),proofs=new WeakMap();
 let route;
 const sweep=()=>{for(const [u,r] of active)if(r.until<=clock())active.delete(u)};
 async function resolve(who){
  const {session:s,binding:a}=await resolveRegistered(who);
  check(fields.every(k=>uuid(a[k]))&&a.sipUsername===who&&a.sipDomain===domain&&
    a.endpointApplied===true&&a.approvedDevice===true&&a.ownsDevice===true&&
    a.exclusiveCallingProfile===true&&a.profileState==='BOUND'&&a.sessionActive===true&&
    a.callerIdAuthorized===true&&a.ownsActiveNumber===true&&a.companyLinkApproved===true&&
    a.explicitlyRevoked!==true&&a.eligible===true&&a.primaryManager===true&&
    Number.isSafeInteger(a.credentialVersion)&&a.credentialVersion>0&&
    s.isPrimary===true&&s.roleName==='Property Manager'&&s.companyId===a.companyId&&s.userId===a.userId&&
    s.sessionId===a.propertySessionId&&Number.isSafeInteger(s.exp)&&s.exp*1000>clock()&&
    Number.isSafeInteger(a.expires)&&a.expires>clock());
  return {s,a};
 }
 async function live(who,connection){
  const r=active.get(who);check(r&&(!connection||connection===r.connection));
  const {s,a}=await resolve(who);
  check(active.get(who)===r&&r.until>clock()&&r.binding===key(a));
  return {s,a,expires:Math.min(s.exp*1000,r.until,a.expires)};
 }
 async function authenticateInvite(handle,uri){
  const p=proofs.get(handle);proofs.delete(handle);
  check(p&&uri===p.uri&&p.until>clock());
  const {s,a}=await live(p.who,p.connection);
  check(a.outboundAllowed===true&&p.binding===key(a));
  return {session:s,identity:{...identity(a),authenticated:true,transport:'tls'}};
 }
 async function readRegistration(s,deviceId){
  sweep();
  const found=[...active.entries()].filter(([,v])=>v.propertySessionId===s.sessionId&&v.deviceId===deviceId);
  if(found.length!==1)return null;
  const {s:actor,a,expires}=await live(found[0][0]);
  check(actor.companyId===s.companyId&&actor.userId===s.userId);
  return {...identity(a),deviceKey:a.deviceKey,extension:a.extension,businessE164:a.businessE164,
    endpointApplied:true,transport:'tls',registration:'REGISTERED',outboundReady:a.outboundAllowed===true,expires};
 }
 async function receive(line){
  sweep();
  check(typeof line==='string'&&line.length<160&&!/[\r\n]/.test(line));
  const m=/^(REGISTER|INVITE|CLOSE) (pc_[0-9a-f]{32}|-) ([1-9][0-9]{0,11}) ([a-z0-9-]{1,40})$/.exec(line);
  check(m);const [,method,who,connection,arg]=m;
  if(method==='CLOSE'){
   check(who==='-'&&arg==='0');
   for(const [u,v] of active)if(v.connection===connection)active.delete(u);
   return 'OK';
  }
  check(who!=='-');
  if(method==='REGISTER'){
   const prior=active.get(who);
   if(arg==='0'){if(prior?.connection===connection)active.delete(who);return 'OK'}
   check(/^[1-9][0-9]?$/.test(arg)&&+arg<=60);
   const {s,a}=await resolve(who);
   check(!prior||prior.binding===key(a));
   check(active.get(who)===prior);
   active.set(who,{connection,binding:key(a),propertySessionId:s.sessionId,
    deviceId:a.deviceId,until:Math.min(clock()+1000*Number(arg),s.exp*1000)});
   return 'OK';
  }
  check(arg.startsWith('wl-')&&uuid(arg.slice(3))&&route);
  const uri='sip:'+arg+'@'+domain+';transport=tls';
  const {a,expires}=await live(who,connection);
  const proof=Object.freeze({});
  proofs.set(proof,{who,connection,uri,binding:key(a),until:Math.min(expires,clock()+3000)});
  const grant=await route(uri,proof);
  const after=await live(who,connection);
  check(key(a)===key(after.a)&&after.a.outboundAllowed===true&&grant.clientRequestId===arg.slice(3)&&
   grant.organizationId===a.organizationId&&grant.fromEndpointId===a.endpointId&&
   grant.callerId===a.businessE164&&grant.phoneNumberId===a.phoneNumberId&&
   grant.initiatedByUserId===a.communicationsUserId&&uuid(grant.callId));
  // Only an authenticated switch admission may consume the reserved id. The registrar
  // never receives a phone number. A lost reply must be reconciled, never retried.
  const result=await admit(grant,{connection,expires:after.expires});
  if(result?.outcome==='ROUTE'){
   check(result.callId===grant.callId&&result.alias===arg.slice(3)&&result.prepared===true&&
     Number.isSafeInteger(result.expires)&&result.expires>clock()&&result.expires<=after.expires&&
     result.expires<=clock()+5000);
   const next=await live(who,connection);check(key(next.a)===key(a)&&next.a.outboundAllowed===true);
   return 'ROUTE';
  }
  check(result?.callId===grant.callId&&['BUSY','NO_ANSWER','UNAVAILABLE'].includes(result.outcome));
  return result.outcome;
 }
 async function attach(directory,routeInvite){
  check(!route&&typeof routeInvite==='function'&&fs.realpathSync(directory)===directory);
  const d=fs.lstatSync(directory);
  check(d.isDirectory()&&d.uid===process.getuid()&&(d.mode & 0o027)===0);
  const path=join(directory,'wl-manager.sock');
  const server=net.createServer({allowHalfOpen:true},socket=>{
   let input='';socket.setTimeout(4500,()=>socket.destroy());
   socket.on('error',()=>socket.destroy());
   socket.on('data',b=>{input+=b.toString('utf8');if(input.length>160)socket.destroy()});
   socket.on('end',async()=>{
    if(socket.destroyed)return;
    try{socket.end(await receive(input))}catch{socket.end('DENIED')}
   });
  });
  server.maxConnections=24;
  server.listen(path);await once(server,'listening');
  fs.chmodSync(path,0o660);route=routeInvite;
  return ()=>{active.clear();server.close();route=null};
 }
 return Object.freeze({authenticateInvite,readRegistration,attach,
  revoke:sid=>{for(const [who,v] of active)if(v.propertySessionId===sid)active.delete(who)}});
}
module.exports={managerSwitch};
