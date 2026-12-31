'use strict'
const C=require('node:crypto')
const path='/integrations/whatslandlord/voice/tenant'
const message=(keyId,b)=>Buffer.from(JSON.stringify(['WL-TENANT-CALL-1',keyId,'POST',path,b.action,b.issuedAt,b.requestId,b.companyId,b.appUserId,b.installationId,b.deviceKey,b.appSessionRef,b.tenantId,b.destination]))
function tenantClient({keyId,privateKey,current,resolveTenant,send=fetch}){
 return async function request(action,requestId,tenantId=null){
  const s=await current()
  if(s?.authorized!==true||!['STATUS','DIAL','RESULT'].includes(action))throw Error('DENIED')
  const {companyId,appUserId,installationId,deviceKey,appSessionRef}=s
  let destination=null
  if(action==='DIAL'){
   const row=await resolveTenant(s,tenantId)
   if(!row||row.id!==tenantId||row.companyId!==companyId||row.active!==true||row.allowed!==true)throw Error('TENANT_DENIED')
   destination=row.e164
  }
  const after=await current()
  if(after?.authorized!==true||['companyId','appUserId','installationId','deviceKey','appSessionRef'].some(k=>s[k]!==after[k]))throw Error('SESSION_CHANGED')
  const b={action,issuedAt:Date.now(),requestId,companyId,appUserId,installationId,deviceKey,appSessionRef,tenantId,destination}
  const signature=C.sign(null,message(keyId,b),privateKey).toString('base64url')
  const r=await send('https://property.whatslandlord.com'+path,{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(7000),headers:{'content-type':'application/json',authorization:'Bearer wl_tenant_v1.'+keyId+'.'+signature},body:JSON.stringify(b)})
  if(!r.ok)throw Error('VOICE_HELD')
  return r.json()
 }
}
module.exports={tenantClient,message,path}
