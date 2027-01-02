'use strict'
// Load inside the existing property worker, with the same database and Firebase project.
// No autonomous job, timer, web endpoint or SMS send is created here.
const {propertyConfig} = require('./property-host.cjs')
function bindWorker({prisma,computeCompanySubscriptionState,keysReady,firebaseApp,getMessaging,lookupInbound}) {
  if (process.env.WL_MESSAGE_PUSH!=='enabled') return propertyConfig({})
  const expected = process.env.WL_PUSH_PROJECT_ID
  if (!expected || firebaseApp?.options?.projectId!==expected || typeof getMessaging!=='function')
    throw Error('Check the approved notification project')
  const messaging=getMessaging(firebaseApp)
  if (typeof messaging?.send!=='function') throw Error('Messaging service unavailable')
  const host=propertyConfig({prisma,computeCompanySubscriptionState,keysReady,messaging,
    verifyActor:async()=>false,lookupInbound})
  async function tick(limit=20) {
    if (!Number.isSafeInteger(limit) || limit<1 || limit>100) throw Error('Invalid batch size')
    // Revocation and expiry always fence dispatch. Retire ciphertext even without device logout.
    await prisma.$executeRaw`UPDATE wl_push_device d JOIN wl_property_sessions s ON
      s.sessionId=d.sessionId AND s.userId=d.userId AND s.companyId=d.companyId
      SET d.active=0,d.sealedToken=NULL,d.updatedAt=${BigInt(Date.now())}
      WHERE d.active=1 AND (s.state<>'ACTIVE' OR s.expires<=${BigInt(Date.now())})`
    const counts={}
    for (let i=0;i<limit;i++) {
      const {status}=await host.dispatchOne()
      if (status==='empty') break
      counts[status]=(counts[status]||0)+1
      if (status==='receipt_pending') break
    }
    return counts
  }
  return Object.freeze({enabled:true,tick,enqueueInbound:host.enqueueInbound,dispatchOne:host.dispatchOne})
}
module.exports={bindWorker}
