// Launched only from run-mysql-test.mjs --property, which supplies a clean environment.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID as id } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { once } from 'node:events'
import { connectSockets } from './socket-fixture.mjs'
import { bindWorker } from './worker.cjs'
const url = process.env.WL_PUSH_TEST_DATABASE_URL
const endpoint = new URL(url)
assert.equal(endpoint.hostname,'127.0.0.1')
assert.equal(endpoint.protocol,'mysql:')
assert.equal(endpoint.username,'push_test')
assert.match(endpoint.pathname,/^\/wl_push_test_[a-f0-9]{32}$/)
assert(!endpoint.search && !endpoint.hash && endpoint.port && !process.env.DATABASE_URL)
assert(!existsSync('.env') && !existsSync('prisma/.env'), 'Use a separate clean checkout with no .env')
const secret = () => randomBytes(32).toString('base64')
const require = createRequire(resolve('package.json'))
const {PrismaClient} = require('@prisma/client')
const raw = new PrismaClient({datasourceUrl:url,log:[]})
const out = m => process.stdout.write(m+'\n')
let appClient, server, sockets
const savedLog=console.log
try {
  const [target] = await raw.$queryRaw`SELECT DATABASE() AS db, COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE()`
  assert.equal(target.db,endpoint.pathname.slice(1))
  assert.equal(Number(target.n),0)
  Object.assign(process.env,{DATABASE_URL:url,API_PREFIX:'/api/v1',WL_PROPERTY_SESSIONS:'durable',
    JWT_ACCESS_SECRET:secret(), JWT_REFRESH_SECRET:secret(),WL_PUSH_KEY_B64:secret(),WL_PUSH_PROJECT_ID:'local-push-test',
    WL_MESSAGE_PUSH:'enabled',WL_RESIDENT_SMS_CARE:'disabled',NODE_ENV:'test'})
  // Provision the actual pinned property schema before the reviewed additive DDL.
  execFileSync(process.execPath,['node_modules/prisma/build/index.js','db','push','--skip-generate',
    '--schema','prisma/schema.prisma'],{timeout:60000,stdio:'pipe',windowsHide:true})
  for (const file of ['ops/wl-property-sessions.sql','ops/wl-push/mysql.sql']) {
    const sql = readFileSync(file,'utf8').replace(/^\s*--.*$/gm,'')
    for (const q of sql.split(';').map(x=>x.trim()).filter(Boolean)) await raw.$executeRawUnsafe(q)
  }
  out('PASS property schema plus durable-session and push migrations')
  const mr=await raw.role.create({data:{name:'Property Manager'}})
  const tr=await raw.role.create({data:{name:'Tenant'}})
  const makeCompany=async()=>raw.company.create({data:{name:'Fixture',code:id(),contactName:'Test',email:id()+'@example.invalid',phone:'0000'}})
  const a=await makeCompany(), b=await makeCompany()
  const pass=secret(), passwordHash=await require('bcrypt').hash(pass,5)
  const makeUser=async(company,role)=>{
    const email=id()+'@example.invalid'
    const u=await raw.user.create({data:{companyId:company.id,roleId:role.id,email,firstName:'Test',lastName:'Fixture',passwordHash}})
    const tenant=role===tr ? await raw.tenant.create({data:{companyId:company.id,status:'Active',email,firstName:'Test',lastName:'Fixture',phone:'0000'}}):null
    return {userId:u.id,email,roleId:role.id,companyId:company.id,roleName:role.name,isPrimary:role===mr,tenant}
  }
  const manager=await makeUser(a,mr),tenant=await makeUser(a,tr),peer=await makeUser(a,tr),other=await makeUser(b,mr)
  const thread=await raw.conversation.create({data:{companyId:a.id,participantType:'TENANT',tenantId:tenant.tenant.id}})
  let leakedContext=false
  console.log=(...args)=>{
    if (args.some(arg=>typeof arg==='string' && arg.includes('DEBUG database.ts'))) leakedContext=true
  }
  const {generateAccessToken,verifyAccessToken}=require('./dist/utils/jwt.js')
  const {computeCompanySubscriptionState,authService}=require('./dist/services/auth.service.js')
  const {communicationsKeysReady}=require('./dist/config/env.js')
  const session=async u=>{
    const tokens=await authService.login(u.email,pass)
    const actor=verifyAccessToken(tokens.accessToken)
    const renewed=await authService.refreshToken(tokens.refreshToken)
    assert(actor.sid && actor.userId===u.userId && actor.roleName===u.roleName)
    assert.equal(verifyAccessToken(renewed.accessToken).sid,actor.sid)
    return {...actor,bearer:renewed.accessToken}
  }
  const m=await session(manager),t=await session(tenant),x=await session(other),p=await session(peer)
  out('PASS compiled tenant and manager login and refresh with SMS preference disabled')
  const app=require('./dist/app.js').default
  appClient=require('./dist/config/database.js').default
  server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  sockets=await connectSockets(server,app,[m,t,p,x])
  const base='http://127.0.0.1:'+server.address().port+'/api/v1'
  async function request(actor,path,body,expected=200,method='POST') {
    const resp=await fetch(base+path,{method,headers:{'Content-Type':'application/json',
        ...(actor?{Authorization:'Bearer '+actor.bearer}:{})},
      body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(8000)})
    const answer=await resp.text()
    assert.equal(resp.status,expected,method+' '+path+' returned '+resp.status+' expected '+expected)
    return answer?JSON.parse(answer):null
  }
  const path='/push/devices', device=()=>({installationId:id(),token:'fcm-test-'+id()})
  const md=device(),td=device(),xd=device(),pd=device()
  const sent=[]
  let inbound=[]
  const dep={prisma:appClient,computeCompanySubscriptionState,keysReady:communicationsKeysReady,
    firebaseApp:{options:{projectId:'local-push-test'}},getMessaging:()=>({async send(payload){sent.push(payload);return 'mock/accepted'}}),
    lookupInbound:async()=>inbound}
  assert.throws(()=>bindWorker({...dep,firebaseApp:{options:{projectId:'foreign'}}}))
  const worker=bindWorker(dep)
  await request(null,path,td,401)
  await request(t,path,{...td,companyId:b.id},400)
  await request(t,path,{...td,token:'bad'},400)
  const noSid={...t};delete noSid.sid;delete noSid.bearer;delete noSid.exp;delete noSid.iat
  const legacy={bearer:generateAccessToken(noSid)}
  await request(legacy,path,td,403)
  for(const [actor,d] of [[m,md],[t,td],[t,td],[x,xd],[p,pd]]) {
    assert.deepEqual(await request(actor,path,d),{registered:true})
  }
  await request(x,path,td,409)
  await request(x,path,{...td,token:device().token},409)
  const active=async()=>Number((await raw.$queryRaw`SELECT COUNT(*) AS n FROM wl_push_device WHERE active=1`)[0].n)
  assert.equal(await active(),4)
  out('PASS real JWT middleware, authenticated registration, server identity, idempotency, project and ownership denial')
  const route='/chat/conversations/'+thread.id
  const send=async(sender,status=201)=>request(sender,route+'/messages',{body:'Fixture text only'},status)
  await send(p,403)
  await send(x,404)
  await request(p,route+'/read',{},403)
  await send(m)
  assert.deepEqual(await worker.tick(),{accepted:1})
  assert.equal(sent[0].token,td.token)
  assert.equal(sent[0].data.kind,'CHAT')
  assert.equal(sent[0].data.conversationId,thread.id)
  assert(!JSON.stringify(sent[0]).includes('Fixture text only'))
  await send(t)
  assert.deepEqual(await worker.tick(),{accepted:1})
  assert.equal(sent[1].token,md.token)
  assert.equal(sent.length,2)
  await sockets.check()
  out('PASS live loopback Socket.IO, scoped events and correct per-socket sender attribution')
  out('PASS compiled chat service, manager to tenant and tenant to manager, peer and cross-company denial')
  const count=()=>raw.chatMessage.count({where:{conversationId:thread.id}})
  const init='/chat/conversations/init'
  await request(t,init,{participantType:'TENANT',participantId:peer.tenant.id},403)
  await request(m,init,{participantType:'TENANT',participantId:tenant.tenant.id})
  const list=a=>request(a,'/chat/conversations',undefined,200,'GET')
  assert(JSON.stringify(await list(t)).includes(thread.id))
  assert(JSON.stringify(await list(m)).includes(thread.id))
  await raw.conversation.update({where:{id:thread.id},data:{status:'ARCHIVED'}})
  for(const a of [t,m]) {
    assert(!JSON.stringify(await list(a)).includes(thread.id))
    await request(a,init,{participantType:'TENANT',participantId:tenant.tenant.id},403)
    await request(a,route+'/messages',undefined,403,'GET')
    await send(a,403)
    await request(a,route+'/read',{},403)
  }
  await raw.conversation.update({where:{id:thread.id},data:{status:'ACTIVE'}})
  await raw.tenant.update({where:{id:tenant.tenant.id},data:{status:'Inactive'}})
  assert(!JSON.stringify(await list(m)).includes(thread.id))
  await request(m,init,{participantType:'TENANT',participantId:tenant.tenant.id},403)
  await raw.tenant.update({where:{id:tenant.tenant.id},data:{status:'Active'}})
  out('PASS archived chat and inactive tenant excluded from list, initialization and history')
  await request(legacy,route+'/read',{},403)
  await send(legacy,403)
  // The actual server handlers run without the unrelated server bootstrap or cron.
  const input={conversationId:thread.id,body:'Synthetic socket fixture'}
  const evt=await sockets.fire(0,'message:send',input,'message:status')
  assert.equal(evt.status,'DELIVERED')
  await sockets.fire(1,'message:read',{conversationId:thread.id},'message:read_receipt')
  assert.equal((await raw.chatMessage.findUnique({where:{id:evt.messageId}})).status,'READ')
  assert.deepEqual(await worker.tick(),{cancelled:1})
  await sockets.checkAudience(3)
  out('PASS compiled Socket.IO send/read, account scope, absent session and authorized thread selection')
  process.env.WL_MESSAGE_PUSH='disabled'
  const savedKey=process.env.WL_PUSH_KEY_B64
  delete process.env.WL_PUSH_KEY_B64
  process.env.WL_TENANT_CHAT_SESSIONS='enabled'
  const whileDisabled=await session(peer)
  assert(whileDisabled.sid)
  await request(whileDisabled,path,pd,404)
  await send(m)
  await sockets.fire(1,'message:send',input,'message:status')
  await sockets.checkAudience(5)
  const before=await count()
  await sockets.fire(2,'message:read',input,'message:error')
  await sockets.fire(3,'message:send',input,'message:error')
  await raw.company.update({where:{id:a.id},data:{status:'Suspended'}})
  await sockets.fire(1,'message:send',input,'message:error')
  await raw.company.update({where:{id:a.id},data:{status:'Active'}})
  assert.equal(await count(),before)
  assert.deepEqual(await worker.tick(),{})
  process.env.WL_PUSH_KEY_B64=savedKey
  process.env.WL_MESSAGE_PUSH='enabled'
  out('PASS push off, no key, fresh tenant login, scoped HTTP and socket delivery, suspended sender denied')
  await send(m)
  await request(t,route+'/read',{})
  assert.deepEqual(await worker.tick(),{cancelled:1})
  await send(m)
  await raw.company.update({where:{id:a.id},data:{status:'Suspended'}})
  assert.deepEqual(await worker.tick(),{cancelled:1})
  await raw.company.update({where:{id:a.id},data:{status:'Active'}})
  await send(m)
  await request(t,path,{installationId:td.installationId},204,'DELETE')
  assert.deepEqual(await worker.tick(),{cancelled:1})
  await request(t,path,td)
  await send(m)
  await request(t,'/communications/session/logout',{})
  await request(t,path,td,403)
  const preLogout=sockets.tenantCount()
  const beforeStale=await count()
  const unread=()=>raw.chatMessage.count({where:{conversationId:thread.id,recipientRole:'TENANT',status:'SENT'}})
  const pendingRead=await unread()
  assert(pendingRead>0)
  for(const mode of ['enabled','disabled']){
    process.env.WL_MESSAGE_PUSH=mode
    for(const action of ['message:read','message:send']){
      const err=await sockets.fire(1,action,input,'message:error')
      assert(['Message unavailable','Read receipt unavailable'].includes(err.error))
    }
    assert.equal(await count(),beforeStale)
    assert.equal(await unread(),pendingRead)
  }
  process.env.WL_MESSAGE_PUSH='enabled'
  out('PASS revoked connected socket cannot send or mark read with alerts enabled or disabled')
  const second=await session(tenant)
  await request(second,path,td)
  assert.deepEqual(await worker.tick(),{cancelled:1})
  assert.equal(sent.length,2)
  out('PASS already read, suspended company, removal, server logout and fresh login cancel old work')
  const sms={kind:'SMS',companyId:a.id,messageId:id(),conversationId:id()}
  const proof={...sms,managerId:m.userId,direction:'INBOUND',channel:'SMS',status:'RECEIVED',receipt:'PROCESSED',
    assignmentCurrent:true,recipientAuthorized:true,binding:'BOUND',isControl:false,read:false}
  const submit=()=>appClient.$transaction(tx=>worker.enqueueInbound(tx,sms))
  for (const records of [[],[proof,proof],[{...proof,companyId:b.id}],[{...proof,isControl:true}],
          [{...proof,direction:'OUTBOUND'}],[{...proof,managerId:x.userId}],[{...proof,read:true}]]) {
    inbound=records
    assert.equal((await submit()).status,'ignored')
  }
  inbound=[proof]
  await submit();await submit()
  assert.deepEqual(await worker.tick(),{accepted:1})
  assert.equal(sent[2].token,md.token)
  assert.deepEqual(sent[2].data,{kind:'SMS',messageId:sms.messageId,conversationId:sms.conversationId})
  sms.messageId=id();inbound=[{...proof,messageId:sms.messageId}]
  await submit();inbound=[]
  assert.deepEqual(await worker.tick(),{cancelled:1})
  assert.equal(sent.length,3)
  out('PASS synthetic authorized inbox mapping, disallowed SMS, duplicates, revoked access, separate SMS routing')
  await raw.$executeRaw`UPDATE wl_property_sessions SET expires=1 WHERE sessionId=${second.sid}`
  const third=await session(tenant)
  await request(third,path,td)
  const rotated=Array.from({length:3},()=>({...device(),installationId:td.installationId}))
  const race=await Promise.all(rotated.map(d=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',
    Authorization:'Bearer '+third.bearer},body:JSON.stringify(d)}).then(async r=>{await r.text();return r.status})))
  assert(race.includes(200))
  assert.equal(Number((await raw.$queryRaw`SELECT COUNT(*) AS n FROM wl_push_device WHERE activeInstallation=${td.installationId}`)[0].n),1)
  await send(m)
  assert.deepEqual(await worker.tick(),{accepted:1})
  assert(rotated.some(d=>d.token===sent.at(-1).token))
  await sockets.checkRevoked(preLogout)
  out('PASS stale connected session excluded from further messages')
  out('PASS expiry, simultaneous refresh and one active installation')
  assert(!leakedContext)
  // Preserve a small synthetic queue for the separate snapshot recovery rehearsal.
  await send(m)
  assert.equal(Number((await raw.$queryRaw`SELECT COUNT(*) AS n FROM wl_push_delivery WHERE state='PENDING'`)[0].n),1)
  out('PASS generic errors and removal of tenant-context debug output')
  out('PROPERTY_PUSH_PASS synthetic data, loopback HTTP, real MySQL and property build, fake FCM')
} finally {
  console.log=savedLog
  if (sockets) await sockets.close()
  if (server?.listening) {server.closeAllConnections();server.close()}
  if (appClient) await appClient.$disconnect()
  await raw.$disconnect()
}
