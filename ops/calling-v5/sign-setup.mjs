import {randomUUID,createHash,sign} from 'node:crypto'
export function signSetup({keyId,privateKey,ownerAccessToken},q){
 if(!/^(?:pc_sess_|wl_voice_session_)[A-Za-z0-9_-]{43}$/.test(ownerAccessToken)||privateKey.asymmetricKeyType!=='ed25519')throw Error('Invalid server context')
 const n=randomUUID(),b=q.buyer,digest=createHash('sha256').update(ownerAccessToken).digest('hex')
 const data=JSON.stringify(['WL-VOICE-SETUP-1',keyId,'POST','/integrations/whatslandlord/numbers/setup',n,
 b.companyId,b.appUserId,b.verifiedEmail,b.issuedAt,q.primaryManager,q.phoneNumberId,q.deviceId,q.sessionId,q.appSessionRef,
 digest,q.action,q.grant??null,q.publicKey??null])
 return 'Bearer wl_voice_v1.'+keyId+'.'+n+'.'+sign(null,Buffer.from(data),privateKey).toString('base64url')
}