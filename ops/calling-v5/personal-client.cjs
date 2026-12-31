'use strict'
const crypto=require('node:crypto')
const digest=b=>crypto.createHash('sha256').update(b).digest('hex')
const check=x=>{if(!x)throw Error('VOICE_SESSION_REFUSED')}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function parse(input){
 const allowed=['companyId','appUserId','verifiedEmail','appSessionRef','issuedAt','expires','nonce','installationId','deviceKey','primaryManager','subscriptionActive','accountActive']
 check(input&&Object.getPrototypeOf(input)===Object.prototype&&Object.keys(input).length===allowed.length&&allowed.every(k=>Object.hasOwn(input,k)))
 const q={...input}
 check([q.companyId,q.appUserId,q.nonce,q.installationId].every(x=>typeof x==='string'&&uuid.test(x)))
 check(typeof q.verifiedEmail==='string'&&q.verifiedEmail.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.verifiedEmail))
 check(typeof q.appSessionRef==='string'&&/^[a-f0-9]{64}$/.test(q.appSessionRef)&&typeof q.deviceKey==='string'&&/^sha256:[a-f0-9]{64}$/.test(q.deviceKey))
 check(Number.isSafeInteger(q.issuedAt)&&Number.isSafeInteger(q.expires)&&q.accountActive===true&&q.primaryManager===true&&q.subscriptionActive===true)
 return Object.freeze(q)
}
function message(keyId,q){
 return Buffer.from(JSON.stringify(['WL-VOICE-SESSION-1',keyId,q.companyId,q.appUserId,q.verifiedEmail,q.appSessionRef,
 q.issuedAt,q.expires,q.nonce,q.installationId,q.deviceKey,q.primaryManager,q.subscriptionActive,q.accountActive]))
}
const C=crypto
const path='/integrations/whatslandlord/voice/personal'
function signed(keyId,b){
 return Buffer.from(JSON.stringify(['WL-PERSONAL-1',keyId,'POST',path,b.action,b.signature,b.publicKey,b.replyKey,b.operation,b.proof]))
}
function client({keyId,privateKey,assertion,publicKey,send=fetch}){
 const q=Object.freeze(parse(assertion))
 const replies=C.generateKeyPairSync('rsa',{modulusLength:2048})
 const sig=v=>C.sign(null,v,privateKey).toString('base64url')
 const signature=sig(message(keyId,q))
 let op
 async function request(action,proof=null){
  const b={action,assertion:q,signature,publicKey:action==='LOGOUT'?null:publicKey,
    replyKey:action==='LOGOUT'?null:replies.publicKey.export({type:'spki',format:'der'}).toString('base64url'),
    operation:action==='PROVE'?op:null,proof}
  const auth='Bearer wl_personal_v1.'+keyId+'.'+sig(signed(keyId,b))
  const res=await send('https://property.whatslandlord.com'+path,{method:'POST',redirect:'error',cache:'no-store',
   signal:AbortSignal.timeout(12000),headers:{'content-type':'application/json',authorization:auth},body:JSON.stringify(b)})
  if(!res.ok)throw Error('PERSONAL_UNAVAILABLE')
  return res.json()
 }
 return {
  async begin(){const a=await request('BEGIN');if(a.state!=='PROOF_REQUIRED'||a.expires<=Date.now())throw Error('HELD')
   op=a.operation;return {operation:op,state:a.state,expires:a.expires,challenge:a.challenge}},
  async prove(operation,proof){
   if(!op||operation!==op)throw Error('HELD')
   const envelope=await request('PROVE',proof)
   if(envelope.state!=='SESSION_SEALED'||envelope.operation!==operation)throw Error('HELD')
   op=null
   const read=k=>Buffer.from(envelope[k],'base64url')
   const secret=C.privateDecrypt({key:replies.privateKey,oaepHash:'sha256'},read('wrapped'))
   try{
    const decipher=C.createDecipheriv('aes-256-gcm',secret,read('iv'))
    decipher.setAAD(Buffer.from(operation));decipher.setAuthTag(read('tag'))
    const row=JSON.parse(Buffer.concat([decipher.update(read('body')),decipher.final()]))
    if(row.appSessionRef!==q.appSessionRef||row.expires<=Date.now())throw Error('HELD')
    return row
   }finally{secret.fill(0)}
  },
  async logout(){return (await request('LOGOUT')).state==='REVOKED'}
 }
}
module.exports={client}
