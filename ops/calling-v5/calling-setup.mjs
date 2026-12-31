// Server only. Never accept the app's claims about a manager, session or device.
import {signSetup} from './sign-setup.mjs'
const url='/integrations/whatslandlord/numbers/setup'
const deny=()=>{throw Error('Calling setup unavailable')}
export function callingSetup({authorize,credentialForCompany,fetchImpl}) {
  return async function setup(session,intent) {
    const context=async()=>{
      const a=await authorize(session)
      if(a?.primaryManager!==true || a.active!==true || a.emailVerified!==true || a.approvedDevice!==true ||
        !a.companyId||!a.userId||!a.email||!a.deviceId||!a.phoneNumberId||!a.sessionId||
        !/^[a-f0-9]{64}$/.test(a.appSessionRef))deny()
      return {buyer:{companyId:a.companyId,appUserId:a.userId,verifiedEmail:a.email},deviceId:a.deviceId,
        phoneNumberId:a.phoneNumberId,sessionId:a.sessionId,appSessionRef:a.appSessionRef,primaryManager:true}
    }
    const signed=await context()
    const owner=await authorize(session)
    if(owner?.sessionId!==signed.sessionId||owner?.companyId!==signed.buyer.companyId||owner?.userId!==signed.buyer.appUserId||typeof fetchImpl!=='function')deny()
    const key=await credentialForCompany(signed.buyer.companyId,'setup',signed.buyer.appUserId)
    const recheck=async()=>{if(JSON.stringify(signed)!==JSON.stringify(await context()))deny()}
    if(!key?.privateKey||!key?.keyId)deny()
    const {action,grant,publicKey}=intent??{}
    if(action!=='BEGIN' && (action!=='CLAIM'||!/^[-\w]{43}$/.test(grant)||!/^[-\w]{350,850}$/.test(publicKey)))deny()
    await recheck()
    const body=JSON.stringify({...signed,buyer:{...signed.buyer,issuedAt:Date.now()},action,...(action==='CLAIM'?{grant,publicKey}:{})})
    const response=await fetchImpl(url,{method:'POST',body,signal:AbortSignal.timeout(20000),cache:'no-store',
      redirect:'error',headers:{authorization:signSetup({keyId:key.keyId,privateKey:key.privateKey,ownerAccessToken:owner.ownerAccessToken},JSON.parse(body)),'content-type':'application/json'}})
    if(!response.ok){await response.body?.cancel();throw Object.assign(Error('Calling unavailable'),{status:response.status})}
    const data=await response.json()
    await recheck()
    if(action==='BEGIN'&&data.state==='CLAIM_REQUIRED'&&/^[-\w]{43}$/.test(data.grant)&&
      Number.isSafeInteger(data.expires)&&data.expires>Date.now()&&data.expires<=Date.now()+60000)
      return {state:data.state,grant:data.grant,expires:data.expires}
    if(!['APPLIED','SIP_PENDING'].includes(data.state))deny()
    const result={state:data.state,registration:'UNVERIFIED',audio:'UNVERIFIED'}
    if(action==='BEGIN')return result
    if(data.state!=='APPLIED'||data.transport!=='tls'||!/^[-\w]{300,800}$/.test(data.wrappedPassword)||
      !/^pc_[0-9a-f]{32}$/.test(data.sipUsername)||data.realm!=='property-comms'||!/^[a-z0-9.-]+$/.test(data.domain))deny()
    const {transport,domain,realm,sipUsername,extension,version,wrappedPassword}=data
    return {...result,transport,domain,realm,sipUsername,extension,version,wrappedPassword}
  }
}
