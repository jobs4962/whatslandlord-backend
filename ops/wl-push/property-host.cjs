'use strict'
// Node 24, property process only. Neither an HTTP listener nor a scheduler is started.
const { createPushService } = require('./push-service.mjs')
const { prismaPushStore } = require('./prisma-store.mjs')
const { chatRecipients } = require('./chat-recipients.mjs')
const { smsRecipients, inboxRef } = require('./sms-event.cjs')

const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const validRole = r => r === 'Property Manager' || r === 'Tenant'
const roleOf = r => r === 'Property Manager' ? 'MANAGER' : r === 'Tenant' ? 'TENANT' : null
const deny = () => { throw Object.assign(Error('Push denied'), {code:'PUSH_DENIED'}) }
const phone = v => /^\+\d+$/.test(v)
async function retiredSession(tx,d) {
  const rows = await tx.$queryRaw`SELECT state,expires FROM wl_property_sessions
    WHERE sessionId=${d.sessionId} AND companyId=${d.companyId} AND userId=${d.userId} FOR SHARE`
  return rows.length === 1 && (['REVOKING','REVOKED'].includes(rows[0].state) || Number(rows[0].expires)<=Date.now())
}
async function membership(tx,a,subscription) {
  if (![a.userId,a.companyId,a.sessionId].every(uuid)) return false
  const rows = await tx.$queryRaw`SELECT s.sessionId,s.userId,s.companyId,s.roleId,r.name AS roleName,u.email,
    c.planName,c.planType,c.trialEndsAt,c.planEndsAt,c.graceEndsAt
    FROM wl_property_sessions s JOIN users u ON u.id=s.userId AND u.companyId=s.companyId AND u.roleId=s.roleId
    JOIN companies c ON c.id=s.companyId JOIN roles r ON r.id=s.roleId
    WHERE s.sessionId=${a.sessionId} AND s.userId=${a.userId} AND s.companyId=${a.companyId}
      AND s.state='ACTIVE' AND s.expires>${BigInt(Date.now())} AND u.status='Active' AND c.status='Active'
    FOR SHARE`
  const x = rows[0]
  if (rows.length!==1 || !validRole(x.roleName) || x.userId!==a.userId || x.companyId!==a.companyId ||
      x.sessionId!==a.sessionId || subscription(x)?.isAccessBlocked!==false) return false
  if (a.roleId && (a.roleId!==x.roleId || a.roleName!==x.roleName || a.email!==x.email)) return false
  if (x.roleName==='Tenant') {
    const t = await tx.tenant.findFirst({where:{email:x.email,companyId:x.companyId,status:'Active'},select:{email:true}})
    if (!t || t.email!==x.email) return false
  }
  return true
}
async function canRead(tx,{userId,companyId,conversationId}) {
  if (![userId,companyId,conversationId].every(uuid)) return false
  const user = await tx.user.findFirst({where:{id:userId,companyId,status:'Active'},
    select:{id:true,companyId:true,email:true,role:{select:{name:true}}}})
  const c = await tx.conversation.findFirst({where:{id:conversationId,companyId,status:'ACTIVE'},
    select:{id:true,companyId:true,tenantId:true,participantType:true,ownerId:true,staffId:true}})
  if (!user || !c || user.id!==userId || user.companyId!==companyId || c.companyId!==companyId ||
      c.id!==conversationId || c.participantType!=='TENANT' || !uuid(c.tenantId) || c.ownerId || c.staffId) return false
  const tenant = await tx.tenant.findFirst({where:{id:c.tenantId,companyId,status:'Active'},select:{id:true,email:true}})
  if (tenant?.id!==c.tenantId) return false
  return user.role.name==='Property Manager' || (user.role.name==='Tenant' && user.email===tenant.email)
}

function createPropertyPush({prisma,computeCompanySubscriptionState:subscription, messaging, lookupInbound,
  enabled=false, key, verifyActor, keysReady=false}) {
  if (enabled!==true) return Object.freeze({ enabled:false, tick:async()=>({}), enqueueChat:async()=>{},
    enqueueInbound:async()=>({status:'disabled'}), dispatchOne:async()=>({status:'disabled'}) })
  if (!keysReady || typeof subscription!=='function' || typeof verifyActor!=='function') deny()
  const resolveRecipients = chatRecipients({canRead,smsRecipients:smsRecipients(lookupInbound)})
  const authenticate = async actor => {
    if (!actor || !validRole(actor.roleName) || !uuid(actor.sid) || !actor.roleId ||
        !Number.isSafeInteger(actor.exp) || actor.exp*1000<=Date.now() ||
        actor.isPrimary!==(actor.roleName==='Property Manager') || await verifyActor(actor)!==true) deny()
    return {userId:actor.userId,companyId:actor.companyId,sessionId:actor.sid}
  }
  const authorizeDevice = (tx,d) => membership(tx,d,subscription)
  const service = createPushService({store:prismaPushStore(prisma,{retiredSession}),authenticate,
    authorizeDevice,resolveRecipients,messaging,enabled,key})
  async function enqueueChat(tx,m,actor) {
    // Support durable primary-manager / tenant conversations only.
    if (!['TENANT','MANAGER'].includes(m.senderRole) || !['TENANT','MANAGER'].includes(m.recipientRole)) return
    if (m.senderRole!==roleOf(actor.roleName) || m.senderId!==actor.userId || m.companyId!==actor.companyId ||
        !(await canRead(tx,{...m,userId:actor.userId}))) deny()
    if (!uuid(actor.sid)) deny()
    if (!Number.isSafeInteger(actor.exp) || actor.exp*1000<=Date.now() ||
        !await membership(tx,{...actor,sessionId:actor.sid},subscription)) deny()
    await service.enqueue(tx,{kind:'CHAT',companyId:m.companyId,messageId:m.id,conversationId:m.conversationId})
  }
  async function enqueueInbound(tx, committed) {
    if (!lookupInbound) return {status:'disabled'}
    const ref = inboxRef(committed)
    if (!ref) return {status:'ignored'}
    const users = await resolveRecipients(tx,ref)
    if (users.length!==1) return {status:'ignored'}
    await service.enqueue(tx,ref)
    return {status:'processed'}
  }
  async function handle(req,res) {
    res.set('Cache-Control','no-store')
    const fail = n => res.status(n).json({code:'PUSH_UNAVAILABLE'})
    if (!req.user || req.headersDistinct?.authorization?.length!==1 ||
        !/^Bearer [^\s,]+$/.test(req.headers.authorization || '')) return fail(401)
    const b = req.body, deleting = req.method==='DELETE'
    if ((!deleting && req.method!=='POST') || Object.keys(req.query||{}).length || !req.is('application/json') ||
        !b || Object.getPrototypeOf(b)!==Object.prototype || !uuid(b.installationId) ||
        Object.keys(b).sort().join(',')!==(deleting ? 'installationId' : 'installationId,token') ||
        (!deleting && (typeof b.token!=='string' || !/^[\x21-\x7e]{20,4096}$/.test(b.token) || phone(b.token)))) return fail(400)
    try {
      if (deleting) {
        await service.revoke(req.user,b.installationId)
        return res.status(204).end()
      }
      return res.status(200).json(await service.register(req.user,b))
    } catch (e) {
      if (e?.code==='PUSH_CONFLICT') return fail(409)
      if (e?.code==='PUSH_DENIED' || e?.message==='Push unavailable') return fail(403)
      return fail(503)
    }
  }
  return Object.freeze({enabled:true,handle,enqueueChat,enqueueInbound,dispatchOne:service.dispatchOne})
}

// Authentication and subscription policy are imported by the property host. No request can choose either.
function propertyConfig(deps) {
  const enabled = process.env.WL_MESSAGE_PUSH==='enabled'
  if (!enabled) return createPropertyPush({enabled:false})
  const b64 = process.env.WL_PUSH_KEY_B64 || ''
  const key = Buffer.from(b64,'base64')
  if (process.env.WL_PROPERTY_SESSIONS!=='durable' || key.length!==32 || key.toString('base64')!==b64) deny()
  return createPropertyPush({...deps,enabled,key})
}
// This guard remains installed when the worker or FCM are disabled.
function tenantChatGuard(prisma,subscription) {
  async function allows(tx,actor,tenantId) {
    if (process.env.WL_PROPERTY_SESSIONS!=='durable' || !actor || !validRole(actor.roleName) ||
        !uuid(actor.sid) || !uuid(actor.roleId) || !Number.isSafeInteger(actor.exp) ||
        actor.isPrimary!==(actor.roleName==='Property Manager') || actor.exp*1000<=Date.now()) return false
    if (!await membership(tx,{...actor,sessionId:actor.sid},subscription)) return false
    if (tenantId!==undefined) {
      if (!uuid(tenantId)) return false
      const t=await tx.tenant.findFirst({where:{id:tenantId, companyId:actor.companyId,status:'Active'},
        select:{id:true,email:true}})
      if (t?.id!==tenantId || (actor.roleName==='Tenant' && t.email!==actor.email)) return false
    }
    return actor.exp*1000>Date.now()
  }
  // The legacy conversation room can include stale joins. Resolve both sides from
  // persisted tenant ownership and recheck each connected session before emitting.
  async function publish(io,companyId,conversationId,m) {
    if (!uuid(companyId) || !uuid(conversationId)) return true
    const thread = await prisma.conversation.findFirst({where:{id:conversationId,companyId},
      select:{participantType:true,tenantId:true,status:true}})
    if (!thread) return true
    if (thread.participantType!=='TENANT') return m ? true : false
    if (!thread.tenantId || thread.status!=='ACTIVE') return true
    const tenant = await prisma.tenant.findFirst({where:{id:thread.tenantId,companyId,status:'Active'},select:{email:true}})
    if (!tenant?.email) return true
    const users = await prisma.user.findMany({where:{companyId,status:'Active',OR:[
      {role:{name:'Property Manager'}},{role:{name:'Tenant'},email:tenant.email}]},select:{id:true}})
    if (!users.length) return true
    const ids = new Set(users.map(u=>u.id))
    const sockets = await io.in([...ids].map(id=>'user:'+id)).fetchSockets()
    for (const socket of sockets) {
      const a = socket.data?.user
      if (!a || a.companyId!==companyId || !ids.has(a.userId) || !uuid(a.sid) || !a.roleId ||
          !validRole(a.roleName) || a.isPrimary!==(a.roleName==='Property Manager') ||
          !Number.isSafeInteger(a.exp) || a.exp*1000<=Date.now()) continue
      const ok = await prisma.$transaction(async tx=>
        await membership(tx,{...a,sessionId:a.sid},subscription) &&
        await canRead(tx,{companyId,userId:a.userId,conversationId}))
      if (!ok || a.exp*1000 <= Date.now()) continue
      if (m) {
        socket.emit('message:new',{...m,isMine:m.senderId===a.userId})
        socket.emit('conversation:updated',{conversationId,lastMessage:m.body,lastMessageAt:m.createdAt,senderId:m.senderId})
      } else socket.emit('message:read_receipt',{conversationId})
    }
    return true
  }
  return Object.freeze({allows,publish})
}
module.exports = { createPropertyPush, propertyConfig, tenantChatGuard }
