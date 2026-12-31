import {randomUUID,createHash} from 'node:crypto'
import {client} from './personal-client.cjs'
import {callingSetup} from './calling-setup.mjs'
import {fetchImpl} from './enrollment-fetch.mjs'
const check=v=>{if(!v)throw Error('VOICE_HELD')}
const fp=k=>'sha256:'+createHash('sha256').update(Buffer.from(k,'base64url')).digest('hex')
const fields=['companyId','appUserId','verifiedEmail','appSessionRef','installationId','deviceKey']
// Use one instance per authenticated session. Only the property server supplies authorize.
export function propertyVoice({session,authorize,signer,send=fetch,setupFetch=fetchImpl}){
 let context,attempt,opened,operation,expires,publicKey,busy=false
 const run=async fn=>{check(!busy);busy=true;try{return await fn()}finally{busy=false}}
 async function current(){
  const a=await authorize(session)
  check(a?.verifiedApp===true&&a.deviceApproved===true&&a.accountActive===true&&a.primaryManager===true&&a.subscriptionActive===true&&a.emailVerified===true&&a.sessionActive===true)
  check(Number.isSafeInteger(a.expires)&&a.expires>Date.now())
  const next=Object.fromEntries(fields.map(k=>[k,a[k]]))
  if(context)check(fields.every(k=>context[k]===a[k])&&context.expires<=a.expires&&context.expires>Date.now())
  else context=Object.freeze({...next,expires:a.expires,primaryManager:true,subscriptionActive:true,accountActive:true})
  return context
 }
 function make(key){
  const assertion={...context,nonce:randomUUID(),issuedAt:Date.now()}
  return client({...signer,assertion,publicKey:key,send})
 }
 async function revoke(){
  check(context&&context.expires>Date.now())
  check(await make(null).logout())
  opened=attempt=operation=publicKey=null
 }
 return {
  begin:key=>run(async()=>{
   check(!attempt&&!opened&&typeof key==='string'&&/^[A-Za-z0-9_-]{392}$/.test(key))
   const a=await current()
   check(fp(key)===a.deviceKey)
   const c=make(key),r=await c.begin()
   await current()
   publicKey=key;attempt=c;operation=r.operation;expires=r.expires
   return r
  }),
  prove:(op,proof)=>run(async()=>{
   check(attempt&&op===operation&&expires>Date.now()&&typeof proof==='string'&&/^[A-Za-z0-9_-]{43}$/.test(proof))
   await current()
   const a=attempt;attempt=null
   opened=await a.prove(op,proof)
   try{
    const setup=callingSetup({fetchImpl:setupFetch,credentialForCompany:async()=>signer,authorize:async()=>{
     const q=await current()
     check(opened.expires>Date.now()&&opened.appSessionRef===q.appSessionRef)
     return {...opened,companyId:q.companyId,userId:q.appUserId,email:q.verifiedEmail,
      primaryManager:true,active:true,emailVerified:true,approvedDevice:true}
    }})
    const grant=await setup(session,{action:'BEGIN'})
    check(grant.state==='CLAIM_REQUIRED')
    const r=await setup(session,{action:'CLAIM',grant:grant.grant,publicKey})
    check(r.domain==='property.whatslandlord.com'&&r.transport==='tls')
    await current()
    return {...r,port:5061,registration:'UNVERIFIED',outboundReady:false}
   }catch(e){await revoke();throw e}
  }),
  logout:()=>run(revoke)
 }
}
