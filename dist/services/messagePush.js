"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.pushEnabled = void 0;
exports.assertTenantSession = assertTenantSession;
exports.assertChatMutation = assertChatMutation;
exports.messagePush = messagePush;
exports.deviceEndpoint = deviceEndpoint;
exports.publishTenantEvent = publishTenantEvent;
const database_1 = __importDefault(require("../config/database"));
const env_1 = require("../config/env");
const auth_service_1 = require("./auth.service");
const communicationsSessions_1 = require("./communicationsSessions");
const appError_1 = require("../utils/appError");
const { propertyConfig, tenantChatGuard } = require('../../ops/wl-push/property-host.cjs');
const chatGuard = tenantChatGuard(database_1.default, auth_service_1.computeCompanySubscriptionState);
async function assertTenantSession(tx, actor, tenantId) {
    if (!env_1.communicationsKeysReady || !await chatGuard.allows(tx, actor, tenantId))
        throw new appError_1.AppError('Chat session unavailable.', 403, 'FORBIDDEN');
}
// Lock the actual conversation before writing. A change of company, type or target
// after the earlier lookup must never redirect an in-flight message or read receipt.
async function assertChatMutation(tx, actor, previous) {
    const rows = await tx.$queryRaw `SELECT id,companyId,participantType,tenantId,ownerId,staffId,status
    FROM conversations WHERE id=${previous.id} AND companyId=${actor.companyId} FOR UPDATE`;
    const c = rows[0];
    if (rows.length !== 1 || c.id !== previous.id || c.companyId !== previous.companyId ||
        c.companyId !== actor.companyId || c.status !== 'ACTIVE' || c.participantType !== previous.participantType ||
        c.tenantId !== previous.tenantId || c.ownerId !== previous.ownerId || c.staffId !== previous.staffId)
        throw new appError_1.AppError('Conversation unavailable.', 403, 'FORBIDDEN');
    if (c.participantType === 'TENANT') {
        if (!c.tenantId || c.ownerId || c.staffId)
            throw new appError_1.AppError('Conversation unavailable.', 403, 'FORBIDDEN');
        await assertTenantSession(tx, actor, c.tenantId);
    }
}
const pushEnabled = () => process.env.WL_MESSAGE_PUSH === 'enabled';
exports.pushEnabled = pushEnabled;
let service;
function messagePush() {
    if (!service)
        service = propertyConfig({
            prisma: database_1.default, computeCompanySubscriptionState: auth_service_1.computeCompanySubscriptionState, keysReady: env_1.communicationsKeysReady,
            verifyActor: (user) => (0, communicationsSessions_1.isPropertySessionActive)((0, communicationsSessions_1.identity)(user), user.roleName),
        });
    return service;
}
async function deviceEndpoint(req, res) {
    res.set('Cache-Control', 'no-store');
    if (!(0, exports.pushEnabled)())
        return res.status(404).end();
    try {
        return await messagePush().handle(req, res);
    }
    catch {
        return res.status(503).json({ code: 'PUSH_UNAVAILABLE' });
    }
}
// A committed message stays committed if a live socket drops. Mobile can fetch on resume.
// Return true whenever this module owns the event, even on a failed authorization lookup.
async function publishTenantEvent(io, companyId, conversationId, message) {
    if (!companyId || !conversationId)
        return true;
    if (message && message.senderRole !== 'TENANT' && message.recipientRole !== 'TENANT')
        return false;
    try {
        return await chatGuard.publish(io, companyId, conversationId, message);
    }
    catch {
        // No contents, tokens, user identifiers or provider response in the log.
        console.warn('Property chat refresh unavailable');
        return true;
    }
}
