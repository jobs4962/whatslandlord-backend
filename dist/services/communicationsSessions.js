"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.durableSessions = void 0;
exports.identity = identity;
exports.recordPropertySession = recordPropertySession;
exports.isPropertySessionActive = isPropertySessionActive;
exports.revokePropertySession = revokePropertySession;
exports.completePropertyRevocation = completePropertyRevocation;
exports.reconcilePropertySessions = reconcilePropertySessions;
const database_1 = __importDefault(require("../config/database"));
const env_1 = require("../config/env");
const appError_1 = require("../utils/appError");
const durableSessions = () => process.env.WL_PROPERTY_SESSIONS === 'durable';
exports.durableSessions = durableSessions;
const denied = () => new appError_1.AppError('Session unavailable', 401, 'SESSION_REVOKED');
const valid = (a) => typeof a?.sessionId === 'string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(a.sessionId) &&
    [a.companyId, a.userId, a.roleId].every(v => typeof v === 'string' && v.length > 0);
function identity(token) {
    const a = { sessionId: token.sid, userId: token.userId, companyId: token.companyId, roleId: token.roleId };
    if (!valid(a))
        throw denied();
    return Object.freeze(a);
}
async function recordPropertySession(refresh) {
    if (!(0, exports.durableSessions)() || !env_1.communicationsKeysReady || !Number.isSafeInteger(refresh.exp) ||
        refresh.exp * 1000 <= Date.now())
        throw denied();
    const a = identity(refresh);
    const n = await database_1.default.$executeRaw `INSERT INTO wl_property_sessions
    (sessionId,userId,companyId,roleId,state,expires)
    VALUES (${a.sessionId},${a.userId},${a.companyId},${a.roleId},'ACTIVE',${refresh.exp * 1000})`;
    if (n !== 1)
        throw denied();
}
async function isPropertySessionActive(a, roleName = 'Property Manager') {
    if (!(0, exports.durableSessions)() || !env_1.communicationsKeysReady || !valid(a) ||
        !['Property Manager', 'Tenant'].includes(roleName))
        return false;
    const rows = await database_1.default.$queryRaw `
    SELECT s.sessionId,s.userId,s.companyId,s.roleId FROM wl_property_sessions s
    JOIN users u ON u.id=s.userId AND u.companyId=s.companyId AND u.roleId=s.roleId
    JOIN companies c ON c.id=s.companyId
    JOIN roles r ON r.id=s.roleId
    WHERE s.sessionId=${a.sessionId} AND s.userId=${a.userId} AND s.companyId=${a.companyId}
    AND s.roleId=${a.roleId} AND s.state='ACTIVE' AND s.expires>${Date.now()}
    AND u.status='Active' AND c.status='Active' AND r.name=${roleName} LIMIT 1`;
    return rows.length === 1 && rows[0].sessionId === a.sessionId && rows[0].userId === a.userId &&
        rows[0].companyId === a.companyId && rows[0].roleId === a.roleId;
}
async function revokePropertySession(a) {
    if (!(0, exports.durableSessions)() || !valid(a))
        return false;
    const n = await database_1.default.$executeRaw `UPDATE wl_property_sessions SET state='REVOKING'
    WHERE sessionId=${a.sessionId} AND userId=${a.userId} AND companyId=${a.companyId}
    AND roleId=${a.roleId} AND state='ACTIVE'`;
    return n === 1;
}
async function completePropertyRevocation(a) {
    if (!(0, exports.durableSessions)() || !valid(a))
        return false;
    const n = await database_1.default.$executeRaw `UPDATE wl_property_sessions SET state='REVOKED'
    WHERE sessionId=${a.sessionId} AND userId=${a.userId} AND companyId=${a.companyId}
    AND roleId=${a.roleId} AND state='REVOKING'`;
    return n === 1;
}
// The existing sole recovery owner calls this on startup and on its normal tick.
// A failed or uncertain host ACK leaves the login disabled for the next pass.
async function reconcilePropertySessions(revoke) {
    if (!(0, exports.durableSessions)())
        return;
    await database_1.default.$executeRaw `UPDATE wl_property_sessions s
    LEFT JOIN users u ON u.id=s.userId AND u.companyId=s.companyId AND u.roleId=s.roleId
    LEFT JOIN companies c ON c.id=s.companyId LEFT JOIN roles r ON r.id=s.roleId
    SET s.state='REVOKING' WHERE s.state='ACTIVE' AND
      (s.expires<=${Date.now()} OR u.id IS NULL OR u.status<>'Active' OR c.id IS NULL OR
       c.status<>'Active' OR r.id IS NULL OR r.name NOT IN ('Property Manager','Tenant'))`;
    // A resident login has no SIP account or manager device to retire.
    await database_1.default.$executeRaw `UPDATE wl_property_sessions s JOIN roles r ON r.id=s.roleId
    SET s.state='REVOKED' WHERE s.state='REVOKING' AND r.name='Tenant'`;
    const pending = await database_1.default.$queryRaw `SELECT sessionId,userId,companyId,roleId
    FROM wl_property_sessions WHERE state='REVOKING' ORDER BY updatedAt,sessionId LIMIT 50`;
    let held = 0;
    for (const a of pending) {
        try {
            if (!valid(a) || await revoke(Object.freeze(a)) !== true || !await completePropertyRevocation(a))
                held++;
            else
                continue;
        }
        catch {
            held++;
        }
        await database_1.default.$executeRaw `UPDATE wl_property_sessions SET updatedAt=CURRENT_TIMESTAMP(3)
      WHERE sessionId=${a.sessionId} AND state='REVOKING'`;
    }
    return { checked: pending.length, held };
}
