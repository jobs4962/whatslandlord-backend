'use strict';
const {publicEncrypt,randomBytes,randomUUID,createHmac}=require('node:crypto');
const {installation,current,same,uuid,requireLine:check}=require('./manager-line.cjs');

const fields=(v,names)=>v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).sort().join()===names;
const hash=/^[a-f0-9]{64}$/;
const fresh=a=>a.exclusiveCallingProfile===true && a.profileState==='EMPTY' &&
  a.managedTransport===true && hash.test(a.profilePeerSha256) && a.profileOriginApproved===true;
const xmlEscape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');

// Use a credential-equivalent digest from the scoped registrar projection only in this response.
// The stock XML section indices are safe only inside a verified empty, dedicated installation.
function render(a,r){
 const d=r.domain,u=r.sipUsername;
 check(r.transport==='tls'&&r.realm==='property-comms'&&d===a.sipDomain&&
  typeof d==='string'&&d.length<=253&&/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)&&
  /^pc_[0-9a-f]{32}$/.test(u)&&/^[0-9a-f]{32}$/.test(r.ha1)&&
  Number.isInteger(a.sipPort)&&a.sipPort>0&&a.sipPort<=65535);
 const cfg={misc:{transient_provisioning:1},sip:{default_proxy:0,verify_server_certs:1,verify_server_cn:1},
   auth_info_0:{username:u,realm:r.realm,domain:d,ha1:r.ha1,algorithm:'MD5'},
   proxy_0:{reg_proxy:'sip:'+d+':'+a.sipPort+';transport=tls',
     reg_identity:'"WhatsLandlord '+a.extension+'" <sip:'+u+'@'+d+'>',reg_expires:60,
     reg_sendregister:1,publish:0,realm:r.realm,refkey:'wl-'+a.deviceId}};
 return '<?xml version="1.0" encoding="UTF-8"?><config xmlns="http://www.linphone.org/xsds/lpconfig.xsd">'+
   Object.entries(cfg).map(([section,values])=>'<section name="'+section+'">'+
     Object.entries(values).map(([k,v])=>'<entry name="'+k+'" overwrite="true">'+xmlEscape(String(v))+'</entry>').join('')+
     '</section>').join('')+'</config>';
}
function managerProfile({journal,key,authority,register,setup,projection,revokeSession,lookupPeer}){
 check(Buffer.isBuffer(key)&&key.length===32&&[authority,register,setup,projection,revokeSession,lookupPeer].every(f=>typeof f==='function'));
 const secret=Buffer.from(key);
 const tag=(...p)=>createHmac('sha256',secret).update(JSON.stringify(p)).digest('hex');
 const slot=a=>tag('slot',a.installationId);
 const binding=a=>tag('owner',a.companyId,a.userId,a.propertySessionId,a.appSessionRef,a.organizationId,
   a.communicationsUserId,a.sessionId,a.deviceKey,a.orderId,a.phoneNumberId,a.endpointId,a.extension,
   a.businessE164,a.profilePeerSha256,a.sipDomain,a.sipPort);
 const version=a=>tag('credential',a.deviceId,a.credentialId,a.credentialVersion);
 const valid=a=>uuid(a.deviceId)&&a.ownsDevice===true&&uuid(a.credentialId)&&
   Number.isSafeInteger(a.credentialVersion)&&a.credentialVersion>0&&a.endpointApplied===true;
 journal.exec(`CREATE TABLE IF NOT EXISTS wl_line_v1(
  slot TEXT PRIMARY KEY,owner TEXT NOT NULL,operation TEXT NOT NULL UNIQUE,proof TEXT,expires INTEGER NOT NULL,
  phase TEXT NOT NULL,credential TEXT UNIQUE)`);
 const put=journal.prepare(`INSERT INTO wl_line_v1 VALUES(?,?,?,?,?,'PROVE',NULL)
   ON CONFLICT(slot) DO UPDATE SET operation=excluded.operation,proof=excluded.proof,expires=excluded.expires,
    phase='PROVE' WHERE owner=excluded.owner AND phase IN ('PROVE','CLAIMING','READY') AND expires<=?`);
 const prove=journal.prepare(`UPDATE wl_line_v1 SET phase='CLAIMING',proof=NULL
   WHERE slot=? AND owner=? AND operation=? AND proof=? AND phase='PROVE' AND expires>?`);
 const ready=journal.prepare(`UPDATE wl_line_v1 SET phase='READY',credential=?,expires=MIN(expires,?)
   WHERE slot=? AND owner=? AND operation=? AND phase='CLAIMING' AND expires>?`);
 const consume=journal.prepare(`UPDATE wl_line_v1 SET phase='SERVED'
   WHERE slot=? AND owner=? AND credential=? AND phase='READY' AND expires>?`);
 const active=journal.prepare("SELECT 1 FROM wl_line_v1 WHERE slot=? AND owner=? AND phase=? AND expires>?");
 const guard=(a,phase,operation)=>{
   check(!journal.isTransaction&&active.get(slot(a),binding(a),phase,Date.now()));
   if(operation)check(journal.prepare('SELECT operation FROM wl_line_v1 WHERE slot=?').get(slot(a)).operation===operation);
 };
 async function step(s,b){
   const begin=b?.action==='BEGIN';
   check((begin&&fields(b,'action,deviceKey,publicKey'))||(b?.action==='PROVE'&&fields(b,'action,deviceKey,operation,proof,publicKey')));
   const pub=installation(b),a=await current(authority,s,b.deviceKey);
   check(fresh(a)&&!journal.isTransaction);
   const index=slot(a),owner=binding(a);
   if(begin){
     const operation=randomUUID(),now=Date.now(),expires=Math.min(now+60000,a.expires,s.exp*1000);
     const bytes=randomBytes(32);
     try{
       const challenge=publicEncrypt({key:pub,oaepHash:'sha256'},bytes).toString('base64url');
       check(expires>now&&put.run(index,owner,tag(operation),tag('proof',operation,bytes.toString('base64url')),expires,now).changes===1);
       return {state:'PROOF_REQUIRED',operation,challenge,expires};
     }finally{bytes.fill(0)}
   }
   check(uuid(b.operation)&&typeof b.proof==='string'&&/^[\w-]{43}$/.test(b.proof));
   const op=tag(b.operation);
   check(prove.run(index,owner,op,tag('proof',b.operation,b.proof),Date.now()).changes===1);
   const again=async()=>{
     const v=await current(authority,s,b.deviceKey);
     check(same(a,v)&&fresh(v)&&binding(v)===owner);
     guard(v,'CLAIMING',op);
     return v;
   };
   // The owner adapter registers only after Keystore proof. Re-read the device
   // binding after the PUT before invoking the existing restricted BEGIN / CLAIM.
   const device=await register(s,b.deviceKey);
   const d=await again();
   check(uuid(device?.id)&&device.id===d.deviceId&&d.ownsDevice===true);
   const start=await setup(s,{action:'BEGIN'});
   const after=await again();
   check(after.deviceId===device.id);
   let versionIssued;
   if(start.state==='CLAIM_REQUIRED'){
     check(!after.credentialId&&start.expires>Date.now());
     const result=await setup(s,{action:'CLAIM',grant:start.grant,publicKey:b.publicKey});
     check(result.state==='APPLIED'&&result.transport==='tls'&&result.domain===after.sipDomain&&
       result.extension===after.extension&&Number.isSafeInteger(result.version));
     versionIssued=result.version;
   }else check(start.state==='APPLIED'&&valid(after)); // Lost response, exact active binding only.
   const v=await again();
   check(valid(v)&&v.deviceId===device.id&&v.credentialVersion===(versionIssued??after.credentialVersion));
   const expires=Math.min(v.expires,s.exp*1000,Date.now()+30000);
   check(ready.run(version(v),expires,index,owner,op,Date.now()).changes===1);
   const row=journal.prepare('SELECT expires FROM wl_line_v1 WHERE operation=?').get(op);
   return {state:'PROFILE_READY',expires:row.expires};
 }
 async function profile(req,res){
   res.setHeader('Cache-Control','no-store, private');
   res.setHeader('Referrer-Policy','no-referrer');
   res.setHeader('X-Content-Type-Options','nosniff');
   try{
     // A dedicated HTTPS listener with required client certificates. No proxy headers,
     // HTTP request data, URL token, IP or User-Agent can provide a session.
     const t=req.socket;
     check(req.method==='GET'&&req.url==='/linphone/profile.xml'&&t.encrypted===true&&t.authorized===true);
     const fp=t.getPeerCertificate().fingerprint256.replaceAll(':','').toLowerCase();
     check(hash.test(fp));
     const {session:s,deviceKey}=await lookupPeer(fp);
     const a=await current(authority,s,deviceKey);
     check(valid(a)&&fresh(a)&&a.profilePeerSha256===fp);
     guard(a,'READY');
     const r=await projection(a);
     check(r?.eligible===true&&['organizationId','communicationsUserId','deviceId','endpointId',
       'sessionId','phoneNumberId','credentialId','credentialVersion','extension'].every(k=>r[k]===a[k]));
     const xml=render(a,r);
     const next=await current(authority,s,deviceKey);
     check(same(a,next)&&fresh(next)&&valid(next)&&!journal.isTransaction&&
       consume.run(slot(next),binding(next),version(next),Date.now()).changes===1);
     res.setHeader('Content-Type','application/xml; charset=utf-8');
     res.statusCode=200;
     res.end(xml);
   }catch{if(!res.headersSent){res.statusCode=403;res.end()}else res.destroy()}
 }
 async function logout(s,b){
   check(fields(b,'')&&s.roleName==='Property Manager'&&uuid(s.sessionId)&&s.isPrimary===true&&!journal.isTransaction);
   // Revocation must still work for a now-ineligible line. The authority returns
   // the exact existing binding from the authenticated session, never from the body.
   const a=await authority(s);
   check(a?.propertySessionId===s.sessionId&&s.userId===a.userId&&s.companyId===a.companyId&&
    uuid(a.sessionId)&&uuid(a.installationId)&&uuid(a.communicationsUserId));
   journal.prepare("UPDATE wl_line_v1 SET phase='BLOCKED',proof=NULL WHERE slot=? AND owner=?").run(slot(a),binding(a));
   check(await revokeSession(s,a)===true);
   return {state:'REVOKED'};
 }
 const wrap=fn=>async(req,res)=>{
   res.set('Cache-Control','no-store');
   try{
     check(!Object.keys(req.query||{}).length);
     const reply=await fn(req.user,req.body);
     return res.status(200).json(reply);
   }catch{return res.status(409).json({code:'LINE_HELD'})}
 };
 // Never expose this predicate in the HTTP router. A SERVED row alone is not
 // registration evidence. Require the exact current assignment and credential.
 const served=journal.prepare("SELECT 1 FROM wl_line_v1 WHERE slot=? AND owner=? AND credential=? AND phase='SERVED'");
 const wasDelivered=a=>valid(a)&&!journal.isTransaction&&!!served.get(slot(a),binding(a),version(a));
 return Object.freeze({setup:wrap(step),logout:wrap(logout),profile,wasDelivered});
}
module.exports={managerProfile};
