// Transaction-bound application read. Never infer a company, user or unit from a number or a name.
export const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
export async function activeResident(tx,{companyId,userId,occurredAt}){
  const now=new Date()
  if(!uuid(userId)||!uuid(companyId)||!Number.isSafeInteger(occurredAt)||occurredAt<=0||occurredAt>now.getTime())return null
  const at=new Date(occurredAt)
  const rows=await tx.$queryRaw`
    SELECT u.id AS actor, u.companyId AS company, u.language AS preferred,
           ro.name AS userRole, t.id AS tenant, t.phone AS phone, l.id AS leaseId,
           un.id AS unitId, un.unitNumber AS unitNumber, p.id AS propertyId
    FROM users u JOIN roles ro ON ro.id=u.roleId
    JOIN companies co ON co.id=u.companyId AND co.status='Active'
    JOIN tenants t ON t.companyId=u.companyId AND t.email=u.email AND t.status='Active'
    JOIN leases l ON l.tenantId=t.id AND l.companyId=u.companyId AND l.status='Active'
         AND l.startDate<=${at} AND l.endDate>${now}
    JOIN units un ON un.id=l.unitId AND un.id=t.unitId AND un.propertyId=l.propertyId
         AND un.status IN ('Occupied','UnderMaintenance')
    JOIN properties p ON p.id=l.propertyId AND p.companyId=u.companyId AND p.status='Active'
    WHERE u.companyId=${companyId} AND u.id=${userId} AND u.status='Active' LIMIT 2`
  const r=rows[0]
  if(rows.length!==1||r.actor!==userId||r.company!==companyId||r.userRole?.toLowerCase()!=='tenant'||
    ![r.tenant,r.leaseId,r.unitId,r.propertyId].every(uuid))return null
  // This query is mandatory. An unavailable restore directory must stop the operation.
  const deleted=await tx.$queryRaw`
    SELECT rb.entityId AS removed, oldunit.unitNumber AS oldNumber FROM restore_bin rb
    LEFT JOIN units oldunit ON oldunit.id=rb.entityId AND oldunit.propertyId=${r.propertyId}
    WHERE (rb.companyId=${companyId} OR rb.companyId IS NULL)
      AND (rb.entityId IN (${r.tenant},${r.leaseId},${r.unitId},${r.propertyId},${userId})
          OR oldunit.id IS NOT NULL)`
  const normalize=v=>String(v??'').trim().replace(/^unit\s+/i,'').trim().toLowerCase()
  if(!normalize(r.unitNumber)||deleted.some(row=>[r.tenant,r.leaseId,r.unitId,r.propertyId,userId].includes(row.removed)||
     normalize(row.oldNumber)===normalize(r.unitNumber)))return null
  return Object.freeze(r)
}
