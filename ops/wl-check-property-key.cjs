'use strict';
// Run via the property service's existing secret injection. No network or file access to keys.
const {createHash,createPublicKey}=require('node:crypto');
const {signingKey}=require('./wl-assigned-sms.cjs');
const expected='7ecc1739312ea5b99167eec7cf98c6f603f0e831eea84ae1fd7abec1f5f597e5';
function check(keyLoader=signingKey){
  try{
    const publicDer=createPublicKey(keyLoader()).export({type:'spki',format:'der'});
    return createHash('sha256').update(publicDer).digest('hex')===expected?'MATCH':'MISMATCH';
  }catch{return 'MISSING_OR_INVALID';}
}
if(require.main===module){
  const result=check();
  console.log('property-01 '+result);
  process.exitCode=result==='MATCH'?0:1;
}
module.exports={check};
