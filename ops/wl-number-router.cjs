'use strict';
const {createNumberOrders}=require('./wl-number-orders.cjs');
const {signingKey}=require('./wl-assigned-sms.cjs');
const errors=new Map([
  ['INVALID_ORDER',400],['ORDER_FORBIDDEN',403],['ORDER_NOT_FOUND',404],
  ['ORDER_CONFLICT',409],['ORDER_AUTH_UNAVAILABLE',503],['CHECK_ORDER_STATUS',503],
  ['ORDER_UNAVAILABLE',503]
]);

// Mount inside the existing authenticated communications router only.
function mountNumberOrders(routes,{prisma,communicationsActor,computeCompanySubscriptionState}){
  let client;
  async function resolveBuyer({user,host}){
    // Re-evaluated by the client both before signing and after the HTTPS response.
    let actor;
    try{actor=await communicationsActor(user);}
    catch(err){if(err?.code==='ACTOR_DENIED')return null;throw err;}
    if(!actor||actor.isPrimary!==true||actor.roleName!=='Property Manager'||
        (host && await host.checkSession(actor)!==true))return null;
    const record=await prisma.user.findUnique({where:{id:actor.userId},select:{
      id:true,email:true,status:true,companyId:true,roleId:true,role:{select:{name:true}},
      company:{select:{id:true,email:true,status:true,planType:true,planName:true,
        trialEndsAt:true,planEndsAt:true,graceEndsAt:true,maxProperties:true,maxUnits:true}}
    }});
    const c=record?.company;
    if(!c||record.id!==actor.userId||record.roleId!==actor.roleId||record.role?.name!==actor.roleName||
       record.status!=='Active'||record.email!==actor.email||record.companyId!==actor.companyId||
       c.id!==actor.companyId||c.status!=='Active'||typeof c.email!=='string'||
       c.email.trim().toLowerCase()!==record.email.trim().toLowerCase()||
       computeCompanySubscriptionState(c)?.isAccessBlocked!==false||
       !Number.isSafeInteger(actor.exp)||actor.exp*1000<=Date.now())return null;
    // The property contract uses the authenticated company owner's account email.
    // This makes no claim of mailbox verification or resident phone ownership.
    return {companyId:c.id,appUserId:record.id,verifiedEmail:record.email.trim().toLowerCase(),
            accountActive:true,primaryManager:true,subscriptionActive:true};
  }
  for(const action of ['search','purchase','status']){
    routes.post('/manager/numbers/'+action,async(req,res)=>{
      res.set('Cache-Control','no-store');
      const fail=(status,code)=>res.status(status).json({code});
      if(!req.user||req.headersDistinct?.authorization?.length!==1||
         !/^Bearer [^\s,]+$/.test(req.headers.authorization||''))return fail(401,'UNAUTHORIZED');
      if(process.env.WL_PROPERTY_SESSIONS!=='durable'||process.env.WL_MANAGER_NUMBERS!=='enabled')
        return fail(503,'ORDER_UNAVAILABLE');
      try{
        if(!req.is('application/json')||Object.keys(req.query||{}).length||!req.body||
           Object.getPrototypeOf(req.body)!==Object.prototype||Buffer.byteLength(JSON.stringify(req.body))>2048)
          return fail(400,'INVALID_ORDER');
        if(!client)client=createNumberOrders({privateKey:signingKey(),resolveBuyer});
        const result=await client[action]({user:req.user,host:req.app.locals.communications},req.body);
        return res.status(200).json(result);
      }catch(err){
        if(res.headersSent){res.end();return;}
        const status=errors.get(err?.code);
        if(!status||status!==err.status)return fail(503,'ORDER_UNAVAILABLE');
        const data={code:err.code};
        if(err.requestId&&err.requestId===req.body?.requestId)data.requestId=err.requestId;
        return res.status(status).json(data);
      }
    });
  }
}
module.exports={mountNumberOrders};
