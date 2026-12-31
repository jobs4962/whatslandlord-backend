import type { Response } from 'express';
import type { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { durableSessions, isPropertySessionActive } from '../services/communicationsSessions';
import prisma from '../config/database';

// Called only after authMiddleware on POST /portal/tenant/sms-care.
export async function residentSmsCare(req: AuthenticatedRequest, res: Response) {
  res.set('Cache-Control', 'no-store');
  const hold = () => res.status(503).json({error: 'CONSENT_UNAVAILABLE'});
  if (!durableSessions() || process.env.WL_RESIDENT_SMS_CARE !== 'enabled') return hold();
  if (req.headersDistinct.authorization?.length !== 1 || !/^Bearer [^\s,]+$/.test(req.headers.authorization || ''))
    return res.status(401).json({error: 'DENIED'});
  if (!req.is('application/json') || Object.keys(req.query || {}).length || !req.body ||
      Buffer.byteLength(JSON.stringify(req.body)) > 2048) return res.status(400).json({error: 'INVALID'});
  try {
    const { residentRelay } = require('../../ops/wl-sms-contacts.cjs');
    const request = residentRelay({prisma, isPropertySessionActive});
    const r = await request(req.user, req.body);
    return res.status(r.status).json(r.body);
  } catch { return hold(); }
}
