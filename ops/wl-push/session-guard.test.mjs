import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as uuid} from 'node:crypto'
import {tenantChatGuard} from './property-host.cjs'

function trial(){
  const user={roleName:'Tenant',roleId:uuid(),userId:uuid(),companyId:uuid(),sid:uuid(),
    exp:Math.floor(Date.now()/1000)+1800,email:'test@example.invalid',isPrimary:false}
  const tenantId=uuid()
  const tx={
    $queryRaw:async()=>[{...user,sessionId:user.sid}],
    tenant:{findFirst:async()=>({id:tenantId,email:user.email})}
  }
  return {user,tenantId,tx,guard:tenantChatGuard(tx,()=>({isAccessBlocked:false}))}
}
async function withSessions(fn){
  const was=process.env.WL_PROPERTY_SESSIONS
  try{process.env.WL_PROPERTY_SESSIONS='durable';await fn()}
  finally{if(was===undefined)delete process.env.WL_PROPERTY_SESSIONS;else process.env.WL_PROPERTY_SESSIONS=was}
}
test('tenant session check is independent of notification credentials',()=>withSessions(async()=>{
  const {guard,tx,user,tenantId}=trial()
  assert.equal(await guard.allows(tx,user,tenantId),true)
  process.env.WL_PROPERTY_SESSIONS='disabled'
  assert.equal(await guard.allows(tx,user,tenantId),false)
}))
test('expired, incomplete, mismatched and reassigned identities fail closed',()=>withSessions(async()=>{
  const {guard,tx,user,tenantId}=trial()
  for (const change of [{exp:0},{exp:undefined},{roleId:uuid()},{email:'another@example.invalid'},
    {userId:uuid()},{companyId:uuid()},{sid:uuid()},{sid:undefined},{isPrimary:true},{roleName:'Co-Manager'}])
    assert.equal(await guard.allows(tx,{...user,...change},tenantId),false)
  assert.equal(await guard.allows(tx,user,uuid()),false)
}))
test('a session that expires during the database check cannot commit',()=>withSessions(async()=>{
  const {guard,tx,user,tenantId}=trial()
  const clock=Date.now
  tx.$queryRaw=async()=>{Date.now=()=>user.exp*1000;return [{...user,sessionId:user.sid}]}
  try{assert.equal(await guard.allows(tx,user,tenantId),false)}finally{Date.now=clock}
}))
test('missing thread is handled without a room broadcast',async()=>{
  const guard=tenantChatGuard({conversation:{findFirst:async()=>null}},()=>({isAccessBlocked:false}))
  assert.equal(await guard.publish({},uuid(),uuid(),{}),true)
  assert.equal(await guard.publish({},uuid(),uuid()),true)
})
test('subscription suspension, ambiguous membership and ended tenant access block chat',()=>withSessions(async()=>{
  const {guard,tx,user,tenantId}=trial()
  assert.equal(await tenantChatGuard(tx,()=>({isAccessBlocked:true})).allows(tx,user,tenantId),false)
  const rows=await tx.$queryRaw()
  tx.$queryRaw=async()=>rows.concat(rows)
  assert.equal(await guard.allows(tx,user,tenantId),false)
  tx.$queryRaw=async()=>rows
  tx.tenant.findFirst=async()=>null
  assert.equal(await guard.allows(tx,user,tenantId),false)
}))
