'use strict'
// Test the compiled property backend with synthetic input and a loopback-only server.
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {once}=require('node:events')
const {spawnSync}=require('node:child_process')
const path=require('node:path')
const {createTenantSchema}=require('../dist/validations/tenant.validation.js')
const {createPropertySchema}=require('../dist/validations/property.validation.js')
const {createUnitSchema}=require('../dist/validations/unit.validation.js')
const {createLeaseSchema}=require('../dist/validations/lease.validation.js')
const {createPaymentSchema}=require('../dist/validations/payment.validation.js')
const {createCrmLeadSchema}=require('../dist/validations/crm.validation.js')
const {validateRequest}=require('../dist/middlewares/validate.middleware.js')
const person={firstName:'QA',lastName:'Resident',email:'qa@example.invalid',phone:'2025550100',password:randomUUID()}
const valid=(schema,body)=>schema.parse({body}).body
const bad=(schema,body)=>assert.equal(schema.safeParse({body}).success,false)
test('configuration preserves numeric bcrypt rounds for default and explicit values',()=>{
  for(const [value,expected] of [[undefined,12],['13',13]]){
    const env={NODE_ENV:'test',CHECKPOINT_DISABLE:'1',DATABASE_URL:'mysql://test:test@127.0.0.1:1/qa'}
    for(const k of ['SystemRoot','PATH','WINDIR','TEMP','TMP'])if(process.env[k])env[k]=process.env[k]
    if(value)env.BCRYPT_SALT_ROUNDS=value
    const config=path.resolve(__dirname,'../dist/config/env.js')
    const result=spawnSync(process.execPath,['-e','const e=require(process.argv[1]).env;process.exit(e.BCRYPT_SALT_ROUNDS===Number(process.argv[2])?0:1)',config,String(expected)],{env,encoding:'utf8',timeout:12000})
    assert.equal(result.status,0)
  }
})
test('new tenant fields, ID checks and required messages',()=>{
  assert.equal(valid(createTenantSchema,person).status,'Pending')
  bad(createTenantSchema,{...person,email:'invalid'})
  bad(createTenantSchema,{...person,unitId:'invalid'})
  for(const [name,message] of [['firstName','First name'],['lastName','Last name'],['phone','Phone number'],['email','Email'],['password','Password']]){
    const r=createTenantSchema.safeParse({body:{...person,[name]:undefined}})
    assert.equal(r.success,false)
    assert(r.error.issues.some(e=>e.message===message+' is required'))
  }
})
test('validation middleware returns the same 422 fields without echoing input',async()=>{
  for(const [body,ok] of [[person,true],[{...person,email:'bad'},false]]){
    const calls=[]
    await validateRequest(createTenantSchema)({body,query:{},params:{}},{},e=>calls.push(e))
    assert.equal(calls.length,1)
    if(ok){assert.equal(calls[0],undefined);continue}
    const e=calls[0]
    assert.equal(e.statusCode,422)
    assert.equal(e.code,'VALIDATION_ERROR')
    assert.deepEqual(e.details,[{field:'body.email',message:'Invalid email address format'}])
    assert(!JSON.stringify(e).includes(person.password))
  }
})
test('property, unit and lead schemas retain defaults and reject invalid values',()=>{
  const property={name:'QA',ownerId:randomUUID(),address:'Test street'}
  assert.equal(valid(createPropertySchema,property).ownershipPercentage,100)
  bad(createPropertySchema,{...property,ownerId:'x'})
  bad(createPropertySchema,{...property,ownershipPercentage:'101'})
  const unit={propertyId:randomUUID(),unitNumber:'QA',rentAmount:'1200.50'}
  assert.equal(valid(createUnitSchema,unit).rentAmount,1200.5)
  bad(createUnitSchema,{...unit,availabilityDate:'invalid'})
  bad(createUnitSchema,{...unit,floor:'1.2'})
  assert.equal(valid(createCrmLeadSchema,{email:person.email,name:'QA',budget:'990'}).budget,990)
  bad(createCrmLeadSchema,{name:'QA',budget:'-2'})
})
test('lease dates and payment values are still validated after conversion',()=>{
  const lease={propertyId:randomUUID(),unitId:randomUUID(),tenantId:randomUUID(),startDate:'2027-01-02',endDate:'2027-04-03',rentAmount:'950',depositAmount:'200'}
  assert.equal(valid(createLeaseSchema,lease).rentAmount,950)
  bad(createLeaseSchema,{...lease,endDate:'2026-04-03'})
  bad(createLeaseSchema,{...lease,rentAmount:'invalid'})
  assert.equal(valid(createPaymentSchema,{amount:'33.50'}).paymentMethod,'ACH')
  for(const v of ['0','-1','text',null])bad(createPaymentSchema,{amount:v})
})
test('HTTP parsers, logging, multipart uploads and status responses on loopback',async()=>{
  const express=require('express'),app=express(),multer=require('multer'),records=[]
  app.use(require('morgan')(':method :status',{stream:{write:msg=>records.push(msg.trim())}}))
  app.post('/tenant',express.json({limit:'16kb'}),validateRequest(createTenantSchema),(req,res)=>res.sendStatus(204))
  app.post('/form',express.urlencoded({extended:true}),(req,res)=>res.json({ok:req.body?.item?.id==='A'}))
  app.post('/upload',multer({storage:multer.memoryStorage(),limits:{fileSize:512,files:1}}).single('sample'),(req,res)=>res.json({bytes:req.file.size}))
  app.use((err,req,res,next)=>res.sendStatus(err.statusCode||400))
  const server=app.listen(0,'127.0.0.1')
  try{
    await once(server,'listening')
    const root='http://127.0.0.1:'+server.address().port
    const post=(route,body,type)=>fetch(root+route,{method:'POST',body,headers:type?{'content-type':type}:{}})
    assert.equal((await post('/tenant',JSON.stringify(person),'application/json')).status,204)
    assert.equal((await post('/tenant','{}','application/json')).status,422)
    assert.deepEqual(await (await post('/form','item%5Bid%5D=A','application/x-www-form-urlencoded')).json(),{ok:true})
    const data=new FormData()
    data.append('sample',new Blob(['sample']),'qa.txt')
    assert.deepEqual(await (await post('/upload',data)).json(),{bytes:6})
    assert.deepEqual(records,['POST 204','POST 422','POST 200','POST 200'])
  }finally{server.closeAllConnections();server.close()}
})
