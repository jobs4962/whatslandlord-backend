// Real loopback Socket.IO over WebSocket. Use only signed synthetic access tokens.
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
const require = createRequire(resolve('package.json'))
export async function connectSockets(server,app,actors) {
  const {Server} = require('socket.io')
  const {attachChatSockets}=require('./dist/services/chatSocket.js')
  const io = new Server(server,{transports:['websocket']})
  app.set('io',io)
  const clients=[]
  attachChatSockets(io)
  io.on('connection', socket => socket.emit('ready',{}))
  async function waitFor(fn) {
    for(let i=0;i<100;i++) {if(fn())return;await sleep(20)}
    throw Error('Socket event timeout')
  }
  async function close() {
    for(const c of clients)c.ws.close()
    await new Promise(resolve=>io.close(resolve))
  }
  try {
    for (const actor of actors) {
      const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/socket.io/?EIO=4&transport=websocket')
      const c={ws,events:[]}
      clients.push(c)
      ws.addEventListener('message',({data})=>{
        if (data.startsWith('0')) ws.send('40'+JSON.stringify({token:actor.bearer}))
        if (data==='2') ws.send('3')
        if (data.startsWith('42')) c.events.push(JSON.parse(data.slice(2)))
      })
      await once(ws,'open',{signal:AbortSignal.timeout(3000)})
      await waitFor(()=>c.events.some(([name])=>name==='ready'))
    }
    const selected=(i,name)=>clients[i].events.filter(([event])=>event===name).map(([,value])=>value)
    async function check() {
      await waitFor(()=>selected(0,'message:new').length>=2 && selected(1,'message:new').length>=2)
      await sleep(50)
      for (const event of ['message:new','conversation:updated']) {
        assert.deepEqual(clients.map((_,i)=>selected(i,event).length),[2,2,0,0])
      }
      assert.deepEqual(selected(0,'message:new').map(x=>x.isMine),[true,false])
      assert.deepEqual(selected(1,'message:new').map(x=>x.isMine),[false,true])
    }
    async function checkRevoked(n) {
      await sleep(50)
      assert.equal(selected(1,'message:new').length,n)
      assert.equal(selected(2,'conversation:updated').length,0)
      assert.equal(selected(3,'conversation:updated').length,0)
    }
    async function fire(i,event,data,expect) {
      const n=selected(i,expect).length
      clients[i].ws.send('42'+JSON.stringify([event,data]))
      await waitFor(()=>selected(i,expect).length>n)
      return selected(i,expect)[n]
    }
    async function checkAudience(n) {
      await waitFor(()=>selected(0,'message:new').length>=n && selected(1,'message:new').length>=n)
      await sleep(60)
      for (const event of ['message:new','conversation:updated']) {
        assert.deepEqual(clients.map((_,i)=>selected(i,event).length),[n,n,0,0])
      }
      for (const i of [2,3]) assert.equal(selected(i,'message:read_receipt').length,0)
    }
    return {check,close,checkRevoked,fire,checkAudience,tenantCount:()=>selected(1,'message:new').length}
  } catch(e) {await close();throw e}
}
