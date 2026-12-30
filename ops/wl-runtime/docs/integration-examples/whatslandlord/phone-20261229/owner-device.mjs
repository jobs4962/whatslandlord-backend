// Server only. Set ownerOrigin at process startup, e.g. the HTTPS origin of the
// approved owner deployment, without /api/v1. Never take this from a request.
// authorize(session) checks both sessions, company membership and the enrolled
// Android device. The owner access token must be a communications user token.
const uuid=x=>typeof x==='string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(x)
const deny=()=>{throw Error('Device registration unavailable')}

export function createDeviceRegistration({ownerOrigin,authorize,fetchImpl=fetch}){
  if(typeof ownerOrigin!=='string'||typeof authorize!=='function')deny()
  let base
  try{base=new URL(ownerOrigin)}catch{deny()}
  if(base.protocol!=='https:'||![base.origin,base.origin+'/'].includes(ownerOrigin)||
     /(?:^|\.)invalid\.?$/i.test(base.hostname))deny()
  return async function register(session,deviceKey){
    if(typeof deviceKey!=='string'||!/^sha256:[a-f0-9]{64}$/.test(deviceKey))deny()
    const context=async()=>{
      const a=await authorize(session)
      if(a?.primaryManager!==true||a.active!==true||a.approvedDevice!==true||a.deviceKey!==deviceKey||
         !uuid(a.organizationId)||!uuid(a.communicationsUserId)||!uuid(a.sessionId)||
         typeof a.appSessionRef!=='string'||!/^[a-f0-9]{64}$/.test(a.appSessionRef)||
         typeof a.ownerAccessToken!=='string'||!/^[!-~]{1,16384}$/.test(a.ownerAccessToken))deny()
      const {organizationId,communicationsUserId,sessionId,appSessionRef,ownerAccessToken}=a
      return {organizationId,communicationsUserId,sessionId,appSessionRef,ownerAccessToken}
    }
    const before=await context()
    const url=base.origin+'/api/v1/organizations/'+before.organizationId+'/telephony/devices/me'
    const response=await fetchImpl(url,{method:'PUT',redirect:'error',cache:'no-store',
      signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json',
        Authorization:'Bearer '+before.ownerAccessToken},
      body:JSON.stringify({platform:'ANDROID',deviceKey})})
    if(response.status!==200){
      await response.body?.cancel()
      throw Object.assign(Error('Device registration unavailable'),{status:response.status})
    }
    // The public projection omits the device key and session ID. Revalidate
    // their trusted binding through authorize() without expecting an echo.
    const device=await response.json().catch(deny)
    if(!uuid(device?.id)||device.organizationId!==before.organizationId||
       device.userId!==before.communicationsUserId||device.status!=='ACTIVE'||device.platform!=='ANDROID')deny()
    const after=await context()
    if(Object.keys(before).some(k=>after[k]!==before[k]))deny()
    return {id:device.id}
  }
}
