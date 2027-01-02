"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const communicationsSessions_1 = require("../services/communicationsSessions");
const auth_service_1 = require("../services/auth.service");
const express_1 = require("express");
const communicationsActor_1 = require("../services/communicationsActor");
const database_1 = __importDefault(require("../config/database"));
const communication_guard_1 = require("../middlewares/communication.guard");
const appError_1 = require("../utils/appError");
const routes = (0, express_1.Router)();
const phone = {
    line: 'line', setup: 'line/setup', logout: 'line/logout',
    contact: 'contact', confirm: 'contact/confirm', history: 'calls/history',
    smsPreview: 'sms/preview', smsConfirm: 'sms/confirm', smsStatus: 'sms/status',
    smsThreads: 'sms/threads', smsMessages: 'sms/messages', smsRead: 'sms/read',
};
// QA34 addresses a tenant. The authenticated caller must remain the primary manager.
const tenantSms = {
    smsTenantEligibility: 'eligibility', smsTenantThreads: 'threads',
    smsTenantMessages: 'messages', smsTenantSend: 'send',
    smsTenantOperation: 'operation', smsTenantRead: 'read',
};
let callingV5Host;
function getDefaultCallingHost() {
    if (process.env.WL_PROPERTY_SESSIONS !== 'durable' || !process.env.WL_PROPERTY_SIGNING_KEY_B64) {
        return undefined;
    }
    if (!callingV5Host) {
        const { createCallingV5Host } = require('../../ops/wl-calling-v5-host.cjs');
        callingV5Host = createCallingV5Host({
            prisma: database_1.default,
            isPropertySessionActive: communicationsSessions_1.isPropertySessionActive,
            computeCompanySubscriptionState: auth_service_1.computeCompanySubscriptionState,
        });
    }
    return callingV5Host;
}
let assignedSms;
function tenantHost() {
    if (process.env.WL_DIRECT_TENANT_MESSAGING !== 'enabled' ||
        process.env.WL_PROPERTY_SESSIONS !== 'durable')
        return undefined;
    if (!assignedSms) {
        const { createAssignedSmsHost } = require('../../ops/wl-assigned-sms.cjs');
        const { managerEvidence } = require('../../ops/wl-sms-contacts.cjs');
        const resolveDirectEvidence = process.env.WL_RESIDENT_SMS_CARE === 'enabled' ? managerEvidence() : undefined;
        assignedSms = createAssignedSmsHost({ prisma: database_1.default, isPropertySessionActive: communicationsSessions_1.isPropertySessionActive, assertChatAllowed: communication_guard_1.assertChatAllowed, resolveDirectEvidence });
    }
    return assignedSms;
}
function route(operation) {
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const hold = (status) => res.status(status).json({ code: 'COMMUNICATIONS_UNAVAILABLE' });
        try {
            const auth = req.headers.authorization;
            if (req.headersDistinct.authorization?.length !== 1 || !auth ||
                !/^Bearer [^\s,]+$/.test(auth))
                return hold(401);
            if (Object.keys(req.query || {}).length || !req.is('application/json') ||
                !req.body || Object.getPrototypeOf(req.body) !== Object.prototype ||
                Buffer.byteLength(JSON.stringify(req.body)) > 8192)
                return hold(400);
            if ('logout' in operation && req.user?.roleName === 'Tenant') {
                if (Object.keys(req.body).length)
                    return hold(400);
                const ref = (0, communicationsSessions_1.identity)(req.user);
                if (!await (0, communicationsSessions_1.isPropertySessionActive)(ref, 'Tenant'))
                    return hold(403);
                if (!await (0, communicationsSessions_1.revokePropertySession)(ref) || !await (0, communicationsSessions_1.completePropertyRevocation)(ref))
                    return hold(503);
                return res.status(200).json({ state: 'REVOKED' });
            }
            const bound = req.app.locals.communications || getDefaultCallingHost();
            const relay = 'phone' in operation && Object.hasOwn(tenantSms, operation.phone);
            // A disabled assigned inbox must never fall back to an older SMS host.
            if (relay && process.env.WL_ASSIGNED_SMS !== 'enabled')
                return hold(503);
            if ('phone' in operation && !relay && operation.phone.startsWith('sms'))
                return hold(410);
            const host = relay ? tenantHost() : bound;
            const actor = await (0, communicationsActor_1.communicationsActor)(req.user);
            if ('logout' in operation) {
                if (Object.keys(req.body).length)
                    return hold(400);
                const { sessionId, userId, companyId, roleId } = actor;
                const ref = Object.freeze({ sessionId, userId, companyId, roleId });
                if (!await (0, communicationsSessions_1.revokePropertySession)(ref))
                    return hold(409);
                if (!bound)
                    return res.status(202).json({ state: 'REVOKING' });
                if (await bound.revokeSession(ref) !== true || !await (0, communicationsSessions_1.completePropertyRevocation)(ref))
                    return hold(503);
                return res.status(200).json({ state: 'REVOKED' });
            }
            if (!host || typeof host.checkSession !== 'function')
                return hold(503);
            if (await host.checkSession(actor) !== true || actor.exp * 1000 <= Date.now())
                return hold(403);
            if (actor.roleName !== 'Property Manager' || !actor.isPrimary)
                return hold(403);
            if (relay && bound) {
                if (await bound.checkSession(actor) !== true)
                    return hold(403);
                if (await bound.chatIsolationReady?.() !== true)
                    return hold(503);
            }
            const key = operation.phone;
            if ((key === 'contact' || key === 'confirm') && req.body.contactType !== 'tenant')
                return hold(400);
            if (key.startsWith('sms') &&
                (process.env.WL_DIRECT_TENANT_MESSAGING !== 'enabled' || process.env.WL_PROPERTY_SESSIONS !== 'durable' ||
                    await host.chatIsolationReady?.() !== true))
                return hold(503);
            const handler = host[key];
            if (typeof handler !== 'function')
                return hold(503);
            // Only the server-verified actor and operation body cross this boundary.
            await handler({ user: actor, body: req.body, query: {} }, res);
        }
        catch (error) {
            if (res.headersSent) {
                res.end();
                return;
            }
            if (error instanceof appError_1.AppError && error.code === 'ACTOR_DENIED')
                return hold(403);
            return hold(503);
        }
    };
}
for (const key of Object.keys(phone)) {
    routes.post('/manager/' + phone[key], route({ phone: key }));
}
for (const key of Object.keys(tenantSms)) {
    routes.post('/tenant/sms/' + tenantSms[key], route({ phone: key }));
}
// Never expose these under an unauthenticated root. Keep the existing voice host.
const { mountNumberOrders } = require('../../ops/wl-number-router.cjs');
mountNumberOrders(routes, { prisma: database_1.default, communicationsActor: communicationsActor_1.communicationsActor, computeCompanySubscriptionState: auth_service_1.computeCompanySubscriptionState });
routes.post('/session/logout', route({ logout: true }));
exports.default = routes;
