'use strict';
// Property server. Use the existing private operation journal on its single writer.
// A preview, an explicit confirmation and a SIP challenge cannot substitute for one another.
const {randomUUID,createHmac}=require('node:crypto');
const {resolveManagerContact,managerContactHandler}=require('./manager-contact.cjs');
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(x);
const number=x=>typeof x==='string'&&/^\+[1-9][0-9]{7,14}$/.test(x);
function check(x){if(!x)throw Error('Business line unavailable');}
function managerDial({journal,key,deviceAuthority,contactDeps,authenticateInvite,reserve}){
 check(Buffer.isBuffer(key)&&key.length===32&&typeof deviceAuthority==='function');
 const secret=Buffer.from(key);
 const tag=(...v)=>createHmac('sha256',secret).update(JSON.stringify(v)).digest('hex');
 journal.exec(`CREATE TABLE IF NOT EXISTS wl_manager_dial_v1 (
   operation TEXT PRIMARY KEY, owner TEXT NOT NULL, binding TEXT NOT NULL, expires INTEGER NOT NULL,
   state TEXT NOT NULL CHECK(state IN ('PREVIEW','CONFIRMED','CONSUMED')), sip_attempt TEXT UNIQUE
 );CREATE INDEX IF NOT EXISTS ix_wl_manager_dial_exp ON wl_manager_dial_v1(expires);
   CREATE TABLE IF NOT EXISTS wl_manager_selector_v1 (
     operation TEXT PRIMARY KEY,kind TEXT NOT NULL,contact_id TEXT NOT NULL,expires INTEGER NOT NULL
   )`);
 const stash=journal.prepare("INSERT INTO wl_manager_selector_v1 VALUES(?,?,?,?)");
 const find=journal.prepare(`SELECT kind AS contactType,contact_id AS contactId
   FROM wl_manager_selector_v1 s JOIN wl_manager_dial_v1 d USING(operation)
   WHERE d.sip_attempt=? AND d.state='CONFIRMED' AND d.expires>? AND s.expires=d.expires`);
 const clear=journal.prepare("DELETE FROM wl_manager_selector_v1 WHERE expires<=?");
 const issue=journal.prepare("INSERT INTO wl_manager_dial_v1 VALUES(?,?,?,?,'PREVIEW',NULL)");
 const get=journal.prepare("SELECT * FROM wl_manager_dial_v1 WHERE operation=?");
 const confirmOnce=journal.prepare(`UPDATE wl_manager_dial_v1 SET state='CONFIRMED',sip_attempt=?
   WHERE operation=? AND state='PREVIEW' AND binding=? AND owner=? AND expires>?
   AND NOT EXISTS(SELECT 1 FROM wl_manager_dial_v1 WHERE owner=? AND expires>? AND state IN ('CONFIRMED','CONSUMED'))`);
 const consume=journal.prepare(`UPDATE wl_manager_dial_v1 SET state='CONSUMED'
   WHERE state='CONFIRMED' AND sip_attempt=? AND binding=? AND owner=? AND expires>?`);
 const sweep=journal.prepare("DELETE FROM wl_manager_dial_v1 WHERE expires < ?");
 const fields=['organizationId','communicationsUserId','sessionId','deviceId','phoneNumberId','endpointId','orderId'];
 async function authorize(contact,session){
   const {companyId,userId,contactType,contactId,destinationE164}=contact;
   const a=Object.freeze({...await deviceAuthority(contact,session)});
   // For tenants this authority also requires the active lease and resident binding.
   check(a.companyId===companyId&&a.userId===userId&&a.contactId===contactId&&
     a.contactType===contactType&&a.verifiedDestination===destinationE164&&
     companyId===session.companyId&&userId===session.userId&&session.roleName==='Property Manager'&&
     a.companyLinkApproved===true&&a.primaryManager===true&&
     a.approvedDevice===true&&a.phoneVerified===true&&a.emailVerified===true&&
     a.consentCurrent===true&&a.outboundAllowed===true&&
     typeof a.appSessionRef==='string'&&/^[a-f0-9]{64}$/.test(a.appSessionRef)&&a.sessionActive===true&&
     a.ownsActiveNumber===true&&a.callerIdAuthorized===true&&a.ownsDevice===true&&
     a.registered===true&&a.outboundReady===true&&a.transport==='tls'&&
     a.exclusiveCallingProfile===true&&a.contactAllowed===true&&a.suppressed===false&&
     (contactType==='vendor'||(contactType==='tenant'&&a.activeResident===true&&uuid(a.leaseId)))&&
     fields.every(k=>uuid(a[k]))&&Number.isSafeInteger(a.credentialVersion)&&a.credentialVersion>0&&
     number(a.businessE164)&&number(destinationE164)&&a.businessE164!==destinationE164&&
     Number.isSafeInteger(a.expires)&&a.expires>Date.now());
   const owner=tag('actor',companyId,userId,a.organizationId,a.phoneNumberId);
   const binding=tag('line',owner,contactType,contactId,destinationE164,a.leaseId,
     a.businessE164,a.credentialVersion,a.appSessionRef,...fields.map(k=>a[k]));
   return {a,owner,binding};
 }
 async function preview(contact,session){
   const {a,owner,binding}=await authorize(contact,session);
   check(await contactDeps.isSessionActive(session)===true);
   const operation=randomUUID(),now=Date.now(),expires=Math.min(a.expires,now+15000);
   check(expires>now&&!journal.isTransaction);
   journal.exec('BEGIN IMMEDIATE');
   try{
     sweep.run(now-86400000);
     clear.run(now);
     stash.run(tag(operation),contact.contactType,contact.contactId,expires);
     issue.run(tag(operation),owner,binding,expires);
     journal.exec('COMMIT');
   }catch(error){journal.exec('ROLLBACK');throw error}
   return Object.freeze({operation,expires,businessE164:a.businessE164,destinationE164:contact.destinationE164});
 }
 async function recheck(session,selector){
   const contact=await resolveManagerContact(contactDeps,session,selector);
   const v=await authorize(contact,session);
   check(await contactDeps.isSessionActive(session)===true&&!journal.isTransaction);
   return {...v,contact};
 }
 // Called from an authenticated native confirmation only. The host resolves selector and
 // session server-side. The returned alias is useless without authentication as this endpoint.
 async function confirm(session,selector,operation){
   check(uuid(operation));
   const ref=tag(operation),row=get.get(ref);
   check(row?.state==='PREVIEW'&&row.expires>Date.now());
   const {a,owner,binding}=await recheck(session,selector);
   const alias=randomUUID(),now=Date.now();
   check(a.expires>now&&a.expires>=row.expires);
   check(confirmOnce.run(tag(alias),ref,binding,owner,now,owner,now).changes===1);
   return Object.freeze({alias,expires:row.expires});
 }
 // Called only after SIP authentication by the trusted switch, never from the public API.
 // Destination and caller ID always come from current property and line records.
 async function accept(session,selector,alias,authenticated){
   check(uuid(alias));
   const {a,owner,binding,contact}=await recheck(session,selector);
   check(authenticated?.authenticated===true&&authenticated.transport==='tls'&&
     fields.every(k=>authenticated[k]===a[k])&&authenticated.credentialVersion===a.credentialVersion);
   const now=Date.now();
   check(a.expires>now&&consume.run(tag(alias),binding,owner,now).changes===1);
   return Object.freeze({callerId:a.businessE164,destination:contact.destinationE164,
      organizationId:a.organizationId,fromEndpointId:a.endpointId,phoneNumberId:a.phoneNumberId,
      initiatedByUserId:a.communicationsUserId,clientRequestId:alias});
 }
 // Handlers must be mounted behind the same property authentication middleware.
 // Do not expose accept() or allow a JSON body to assert a SIP identity.
 async function confirmHandler(req,res){
   res.set('Cache-Control','no-store');
   try{
     check(Object.keys(req.query||{}).length===0&&req.body&&
       Object.keys(req.body).sort().join(',')==='contactId,contactType,operation');
     const {contactId,contactType,operation}=req.body;
     const reply=await confirm(req.user,{contactId,contactType},operation);
     check(await contactDeps.isSessionActive(req.user)===true);
     return res.status(200).json(reply);
   }catch{
     return res.status(409).json({code:'CALL_PREVIEW_UNAVAILABLE'});
   }
 }
 const contactHandler=managerContactHandler(contactDeps,preview);
 async function routeInvite(uri,channel){
   // The switch passes its opaque, authenticated transaction handle. Never trust
   // P-Asserted-Identity, From, a device id or an application-authored SIP proof.
   const m=typeof uri==='string'&&/^sip:wl-([a-f0-9-]{36})@property[.]whatslandlord[.]com;transport=tls$/.exec(uri);
   check(m&&m[0]===uri&&uuid(m[1])&&typeof authenticateInvite==='function'&&typeof reserve==='function');
   const {session,identity}=await authenticateInvite(channel,uri);
   check(session?.isPrimary===true&&identity?.authenticated===true&&identity.transport==='tls'&&
     identity.propertySessionId===session.sessionId&&uuid(session.sessionId));
   const target=find.get(tag(m[1]),Date.now());
   check(target);
   const grant=await accept(session,{...target},m[1],identity);
   // No provider retry on error. Reconcile the original clientRequestId in history.
   const input=Object.freeze({clientRequestId:grant.clientRequestId,destination:grant.destination,
     callerIdentityPhoneNumberId:grant.phoneNumberId});
   const call=await reserve(session,grant.organizationId,input,grant);
   check(uuid(call?.id)&&call.direction==='OUTBOUND'&&call.organizationId===grant.organizationId&&
     call.initiatedByUserId===grant.initiatedByUserId&&call.fromEndpointId===grant.fromEndpointId&&
     Object.keys(input).every(k=>call[k]===input[k]));
   return Object.freeze({callId:call.id,...grant});
 }
 return Object.freeze({preview,confirm,accept,contactHandler,confirmHandler,routeInvite});
}
module.exports={managerDial};
