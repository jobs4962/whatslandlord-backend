import { completePropertyRevocation, identity, isPropertySessionActive, revokePropertySession, type PropertyIdentity } from '../services/communicationsSessions';
import { computeCompanySubscriptionState } from '../services/auth.service';
import { Router } from 'express';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { communicationsActor } from '../services/communicationsActor';
import prisma from '../config/database';
import { assertChatAllowed } from '../middlewares/communication.guard';
import { AppError } from '../utils/appError';

const routes = Router();
const phone = {
  line: 'line', setup: 'line/setup', logout: 'line/logout',
  contact: 'contact', confirm: 'contact/confirm', history: 'calls/history',
  smsPreview: 'sms/preview', smsConfirm: 'sms/confirm', smsStatus: 'sms/status',
  smsThreads: 'sms/threads', smsMessages: 'sms/messages', smsRead: 'sms/read',
} as const;
// QA34 addresses a tenant. The authenticated caller must remain the primary manager.
const tenantSms = {
  smsTenantEligibility: 'eligibility', smsTenantThreads: 'threads',
  smsTenantMessages: 'messages', smsTenantSend: 'send',
  smsTenantOperation: 'operation', smsTenantRead: 'read',
} as const;
type Phone = keyof typeof phone | keyof typeof tenantSms;
type Actor = Awaited<ReturnType<typeof communicationsActor>>;
type Body = Record<string, unknown>;
type ManagerHandler = (request: {user: Actor, body: Body, query: {}}, response: Response) => Promise<unknown>;

export type CommunicationsHost = Partial<Record<Phone, ManagerHandler>> & {
  checkSession: (actor: Actor) => Promise<boolean>;
  revokeSession: (actor: PropertyIdentity) => Promise<boolean>;
  chatIsolationReady?: () => Promise<boolean>;
};

let callingV5Host: CommunicationsHost | undefined;
function getDefaultCallingHost(): CommunicationsHost | undefined {
  if (process.env.WL_PROPERTY_SESSIONS !== 'durable' || !process.env.WL_PROPERTY_SIGNING_KEY_B64) {
    return undefined;
  }
  if (!callingV5Host) {
    const { createCallingV5Host } = require('../../ops/wl-calling-v5-host.cjs');
    callingV5Host = createCallingV5Host({
      prisma,
      isPropertySessionActive,
      computeCompanySubscriptionState,
    });
  }
  return callingV5Host;
}

// Scope this relay to the six QA34 tenant endpoints. Leave all other host bindings intact.
type SmsHost = Omit<CommunicationsHost, 'revokeSession'>;
let assignedSms: SmsHost | undefined;
function tenantHost(): SmsHost | undefined {
  if (process.env.WL_DIRECT_TENANT_MESSAGING !== 'enabled' ||
      process.env.WL_PROPERTY_SESSIONS !== 'durable') return undefined;
  if (!assignedSms) {
    const { createAssignedSmsHost } = require('../../ops/wl-assigned-sms.cjs');
    const { managerEvidence } = require('../../ops/wl-sms-contacts.cjs');
    const resolveDirectEvidence = process.env.WL_RESIDENT_SMS_CARE === 'enabled' ? managerEvidence() : undefined;
    assignedSms = createAssignedSmsHost({ prisma, isPropertySessionActive, assertChatAllowed, resolveDirectEvidence });
  }
  return assignedSms;
}

function route(operation: {phone: Phone} | {logout: true}) {
  return async (req: AuthenticatedRequest, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const hold = (status: number) => res.status(status).json({code: 'COMMUNICATIONS_UNAVAILABLE'});
    try {
      const auth = req.headers.authorization;
      if (req.headersDistinct.authorization?.length !== 1 || !auth ||
          !/^Bearer [^\s,]+$/.test(auth)) return hold(401);
      if (Object.keys(req.query || {}).length || !req.is('application/json') ||
          !req.body || Object.getPrototypeOf(req.body) !== Object.prototype ||
          Buffer.byteLength(JSON.stringify(req.body)) > 8192) return hold(400);
      if ('logout' in operation && req.user?.roleName === 'Tenant') {
        if (Object.keys(req.body).length) return hold(400);
        const ref = identity(req.user);
        if (!await isPropertySessionActive(ref, 'Tenant')) return hold(403);
        if (!await revokePropertySession(ref) || !await completePropertyRevocation(ref)) return hold(503);
        return res.status(200).json({state:'REVOKED'});
      }
      const bound: CommunicationsHost | undefined = req.app.locals.communications || getDefaultCallingHost();
      const relay = 'phone' in operation && Object.hasOwn(tenantSms, operation.phone);
      // A disabled assigned inbox must never fall back to an older SMS host.
      if (relay && process.env.WL_ASSIGNED_SMS !== 'enabled') return hold(503);
      if ('phone' in operation && !relay && operation.phone.startsWith('sms')) return hold(410);
      const host = relay ? tenantHost() : bound;
      const actor = await communicationsActor(req.user);
      if ('logout' in operation) {
        if (Object.keys(req.body).length) return hold(400);
        const {sessionId,userId,companyId,roleId} = actor;
        const ref = Object.freeze({sessionId,userId,companyId,roleId});
        if (!await revokePropertySession(ref)) return hold(409);
        if (!bound) return res.status(202).json({state:'REVOKING'});
        if (await bound.revokeSession(ref) !== true || !await completePropertyRevocation(ref)) return hold(503);
        return res.status(200).json({state:'REVOKED'});
      }
      if (!host || typeof host.checkSession !== 'function') return hold(503);
      if (await host.checkSession(actor) !== true || actor.exp * 1000 <= Date.now()) return hold(403);
      if (actor.roleName !== 'Property Manager' || !actor.isPrimary) return hold(403);
      if (relay && bound) {
        if (await bound.checkSession(actor) !== true) return hold(403);
        if (await bound.chatIsolationReady?.() !== true) return hold(503);
      }
      const key = operation.phone;
      if ((key === 'contact' || key === 'confirm') && req.body.contactType !== 'tenant') return hold(400);
      if (key.startsWith('sms') &&
          (process.env.WL_DIRECT_TENANT_MESSAGING !== 'enabled' || process.env.WL_PROPERTY_SESSIONS !== 'durable' ||
           await host.chatIsolationReady?.() !== true)) return hold(503);
      const handler = host[key];
      if (typeof handler !== 'function') return hold(503);
      // Only the server-verified actor and operation body cross this boundary.
      await handler({user: actor, body: req.body, query: {}}, res);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (error instanceof AppError && error.code === 'ACTOR_DENIED') return hold(403);
      return hold(503);
    }
  };
}

for (const key of Object.keys(phone) as (keyof typeof phone)[]) {
  routes.post('/manager/' + phone[key], route({phone: key}));
}
for (const key of Object.keys(tenantSms) as (keyof typeof tenantSms)[]) {
  routes.post('/tenant/sms/' + tenantSms[key], route({phone: key}));
}
// Never expose these under an unauthenticated root. Keep the existing voice host.
const { mountNumberOrders } = require('../../ops/wl-number-router.cjs');
mountNumberOrders(routes, { prisma, communicationsActor, computeCompanySubscriptionState });
routes.post('/session/logout', route({logout:true}));
export default routes;
