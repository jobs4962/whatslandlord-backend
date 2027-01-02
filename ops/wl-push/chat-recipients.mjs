// Resolver for the reviewed property Conversation / ChatMessage schema.
// canRead must enforce the deployed property's current conversation ACL.
export function chatRecipients({ canRead, smsRecipients }) {
  if (typeof canRead !== 'function') throw new Error('Conversation authorization required')
  return async (tx, ref) => {
    // SMS inbox identity must be resolved by its own trusted, persisted inbox mapping.
    if (ref.kind === 'SMS') return smsRecipients ? smsRecipients(tx, ref) : []
    if (ref.kind !== 'CHAT') return []
    const message = await tx.chatMessage.findFirst({
      where: { id: ref.messageId, companyId: ref.companyId, conversationId: ref.conversationId, status: { in: ['SENT','DELIVERED'] } },
      select: { id: true, senderId: true, recipientRole: true, recipientId: true }
    })
    const conversation = await tx.conversation.findFirst({
      where: { id: ref.conversationId, companyId: ref.companyId, status: 'ACTIVE' },
      select: { participantType: true, tenantId: true, ownerId: true, staffId: true }
    })
    if (!message || !conversation) return []
    const participant = { TENANT: conversation.tenantId, OWNER: conversation.ownerId, STAFF: conversation.staffId }
    if (Object.values(participant).filter(Boolean).length !== 1 || !participant[conversation.participantType]) return []
    let where
    if (message.recipientRole === 'MANAGER' && message.recipientId === 'OFFICE') {
      where = { companyId: ref.companyId, status: 'Active', role: { name: { in: ['Property Manager', 'Manager'] } } }
    } else {
      const role = message.recipientRole
      if (!Object.hasOwn(participant, role) || role !== conversation.participantType ||
          !participant[role] || participant[role] !== message.recipientId) return []
      const model = role === 'TENANT' ? tx.tenant : role === 'OWNER' ? tx.owner : tx.staffProfile
      const entity = await model.findFirst({
        where: { id: participant[role], companyId: ref.companyId, ...(role === 'TENANT' ? { status: 'Active' } : {}) },
        select: { email: true }
      })
      if (!entity?.email) return []
      const roleName = { TENANT: 'Tenant', OWNER: 'Owner', STAFF: 'Maintenance Staff' }[role]
      where = { companyId: ref.companyId, status: 'Active', email: entity.email, role: { name: roleName } }
    }
    const users = await tx.user.findMany({ where, select: { id: true } })
    const permitted = []
    for (const user of users) {
      if (user.id !== message.senderId && await canRead(tx, {
        userId: user.id, companyId: ref.companyId, conversationId: ref.conversationId
      }) === true) permitted.push(user.id)
    }
    return permitted
  }
}
