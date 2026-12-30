// Trusted bootstrap, loaded before listen(). No independent HTTP server or SMS sender.
import business from './phone/manager-business.cjs'
import projection from './phone/manager-projection.cjs'
import {directTenantMessaging} from './direct/direct.mjs'

const requireValue = ok => { if (!ok) throw new Error('Private communications binding required') }
export async function installManagerIntegration(app,d) {
  requireValue(app?.locals&&!app.locals.communications)
  const {sessions,property,resolveBinding,communicationsQuery,chatIsolationReady,calling,sms}=d
  requireValue([sessions?.isPropertySessionActive,sessions?.reconcilePropertySessions,resolveBinding,communicationsQuery].every(x=>typeof x==='function'))
  const live = async s => s?.isPrimary===true && s.roleName==='Property Manager' &&
    Number.isSafeInteger(s.exp)&&s.exp*1000>Date.now()&&await sessions.isPropertySessionActive(s)===true
  // A missing switch must not redirect SMS, nor should unavailable messaging
  // interfere with calling. Only explicitly enabled capabilities are mounted.
  const handlers={checkSession:live,chatIsolationReady,revokeSession:d.revokeSession}
  let direct,phone
  if (sms?.enabled===true) {
    requireValue([chatIsolationReady,sms.policy,sms.assertChatAllowed,sms.messaging?.sendForTenant].every(x=>typeof x==='function')&&sms.db&&property)
    direct=directTenantMessaging({...sms,property,resolveBinding,checkSession:live,chatIsolationReady,
      assigned:projection.managerProjection(communicationsQuery).assigned})
    Object.assign(handlers,direct.handlers)
  }
  if (calling?.enabled===true) {
    phone=await business.businessCalling({...calling,prisma:property,sessions,communicationsQuery,resolveBinding})
    Object.assign(handlers,phone.handlers)
  }
  requireValue(typeof handlers.revokeSession==='function'&&!!(direct||phone))
  const host=Object.freeze(handlers)
  app.locals.communications=host
  return Object.freeze({
    // Supply only to the existing dedicated mTLS transport, never the app router.
    profile:phone?.profile,
    reconcile:()=>sessions.reconcilePropertySessions(host.revokeSession),
    close:()=>{ if(app.locals.communications===host)delete app.locals.communications;phone?.close() }
  })
}
