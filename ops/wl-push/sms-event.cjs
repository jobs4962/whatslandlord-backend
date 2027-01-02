'use strict'
// Existing private inbox consumer only. The event is a lookup hint, never a proof of ownership.
const uuid = v => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
function inboxRef(row) {
  if (!row || row.kind!=='SMS' || ![row.companyId,row.messageId,row.conversationId].every(uuid)) return null
  return {kind:'SMS',companyId:row.companyId,messageId:row.messageId,conversationId:row.conversationId}
}
function smsRecipients(lookup) {
  return async (tx,ref) => {
    if (typeof lookup!=='function' || !inboxRef(ref)) return []
    const rows = await lookup(tx,inboxRef(ref))
    if (!Array.isArray(rows) || rows.length!==1) return []
    const r=rows[0]
    if (!r || r.companyId!==ref.companyId || r.messageId!==ref.messageId || r.conversationId!==ref.conversationId ||
        r.direction!=='INBOUND' || r.channel!=='SMS' || r.status!=='RECEIVED' || r.receipt!=='PROCESSED' ||
        r.assignmentCurrent!==true || r.binding!=='BOUND' || r.recipientAuthorized!==true ||
        r.isControl!==false || r.read!==false || !uuid(r.managerId)) return []
    const manager = await tx.user.findFirst({where:{id:r.managerId,companyId:r.companyId,
      status:'Active',role:{name:'Property Manager'}},select:{id:true,companyId:true}})
    return manager?.id===r.managerId && manager.companyId===r.companyId ? [manager.id] : []
  }
}
module.exports = { inboxRef, smsRecipients }
