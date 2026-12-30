// Extracted from conversation-http.mjs for the same authenticated in-process
// manager check. No second HTTP listener, app status policy or service key.
const check=x=>{if(!x)throw Error('Tenant messaging unavailable')}
export async function currentManager(tx,session){
   const managers=await tx.$queryRaw`SELECT u.id,u.companyId,r.name AS managerRole
    FROM users u JOIN roles r ON r.id=u.roleId JOIN companies c ON c.id=u.companyId AND c.status='Active'
    WHERE u.id=${session.userId} AND u.companyId=${session.companyId} AND u.status='Active'
      AND NOT EXISTS(SELECT 1 FROM restore_bin b WHERE b.entityId=u.id AND (b.companyId=u.companyId OR b.companyId IS NULL))
    LIMIT 2`
   check(managers.length===1&&managers[0].id===session.userId&&managers[0].companyId===session.companyId&&
    managers[0].managerRole===session.roleName)
}
