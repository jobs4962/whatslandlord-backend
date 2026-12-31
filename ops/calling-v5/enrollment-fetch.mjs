const path='/integrations/whatslandlord/numbers/setup'
export function fetchImpl(route,opts){
 if(route!==path||opts?.method!=='POST'||opts.redirect!=='error'||typeof opts.body!=='string'||Buffer.byteLength(opts.body)>4096||!opts.headers?.authorization?.startsWith('Bearer wl_voice_v1.property-01.'))throw Error('Invalid enrollment request')
 return fetch('https://property.whatslandlord.com'+path,{method:'POST',redirect:'error',cache:'no-store',credentials:'omit',signal:opts.signal,body:opts.body,headers:{authorization:opts.headers.authorization,'content-type':'application/json'}})
}
