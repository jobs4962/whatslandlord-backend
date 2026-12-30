import { completePropertyRevocation, revokePropertySession, type PropertyIdentity } from '../services/communicationsSessions';
import { Router } from 'express';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { communicationsActor } from '../services/communicationsActor';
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
      const host: CommunicationsHost | undefined = req.app.locals.communications;
      if (!host || typeof host.checkSession !== 'function') return hold(503);
      const actor = await communicationsActor(req.user);
      if ('logout' in operation) {
        if (Object.keys(req.body).length) return hold(400);
        const {sessionId,userId,companyId,roleId} = actor;
        const ref = Object.freeze({sessionId,userId,companyId,roleId});
        if (!await revokePropertySession(ref)) return hold(409);
        if (await host.revokeSession(ref) !== true || !await completePropertyRevocation(ref)) return hold(503);
        return res.status(200).json({state:'REVOKED'});
      }
      if (await host.checkSession(actor) !== true || actor.exp * 1000 <= Date.now()) return hold(403);
      if (actor.roleName !== 'Property Manager' || !actor.isPrimary) return hold(403);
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
routes.post('/session/logout', route({logout:true}));
export default routes;
