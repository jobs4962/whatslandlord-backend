import { identity, isPropertySessionActive } from '../services/communicationsSessions.js';
import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken, TokenPayload } from '../utils/jwt.js';
import { AppError } from '../utils/appError.js';
import { tenantContext } from '../utils/tenantContext.js';
import prisma from '../config/database.js';
import { computeCompanySubscriptionState } from '../services/auth.service.js';

export interface AuthenticatedRequest extends Request {
  user?: TokenPayload;
}

const isSubscriptionBypassRoute = (req: Request): boolean => {
  const rawPath = String(req.originalUrl || req.url || '').split('?')[0].toLowerCase();
  const normalizedPath = rawPath.replace(/^\/api\/v\d+/, '');
  const method = String(req.method || 'GET').toUpperCase();

  if (normalizedPath === '/auth/session-status') return true;
  if (normalizedPath === '/auth/plans' || normalizedPath === '/auth/hosted-return') return true;
  if (normalizedPath === '/portal/superadmin/billing' || normalizedPath === '/superadmin/billing') return true;
  if (normalizedPath === '/superadmin/plans' && method === 'GET') return true;
  if (normalizedPath.startsWith('/superadmin/upgrade/')) return true;
  if (normalizedPath === '/superadmin/process-payment') return true;

  return false;
};

export async function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;

  let payload: TokenPayload;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next(new AppError('Authentication credentials (Bearer token) are missing or invalid.', 401, 'UNAUTHORIZED'));
  }

  const token = authHeader.split(' ')[1];
  try {
    payload = verifyAccessToken(token);
    req.user = payload;
  } catch (error: any) {
    return next(new AppError(error.message || 'Authentication token is invalid or expired.', 401, 'UNAUTHORIZED'));
  }

  try {
    // A revoked durable login must not continue on non-communications endpoints.
    if (payload.sid !== undefined && !await isPropertySessionActive(identity(payload), payload.roleName)) {
      return next(new AppError('Session unavailable', 403, 'SESSION_REVOKED'));
    }
    const userRole = payload.roleName;

    // Enforce company subscription lock at API layer (prevents outdated/unpatched clients from bypassing trial/plan expiry)
    if (payload.companyId && userRole !== 'Super Admin' && !isSubscriptionBypassRoute(req)) {
      const company = await prisma.company.findUnique({
        where: { id: payload.companyId },
        select: {
          status: true,
          planName: true,
          planType: true,
          maxProperties: true,
          maxUnits: true,
          trialEndsAt: true,
          planEndsAt: true,
          graceEndsAt: true,
        },
      });
      if (company) {
        if (company.status !== 'Active') {
          return next(new AppError('Your company account is suspended. Please contact support.', 403, 'COMPANY_SUSPENDED'));
        }
        const subState = computeCompanySubscriptionState(company);
        if (subState.isAccessBlocked) {
          const msg = subState.isTrialExpired
            ? 'Your free trial has expired. Please upgrade to a paid plan to continue.'
            : 'Your company subscription has expired. Please renew your plan to continue.';
          return next(new AppError(msg, 403, 'COMPANY_SUBSCRIPTION_EXPIRED'));
        }
      }
    }

    let tenantId: string | undefined;
    let ownerId: string | undefined;
    let staffId: string | undefined;

    if (userRole === 'Tenant') {
      const tenant = await prisma.tenant.findFirst({ where: { email: payload.email, companyId: payload.companyId }, select: { id: true } });
      tenantId = tenant?.id;
    } else if (userRole === 'Owner') {
      const owner = await prisma.owner.findFirst({ where: { email: payload.email } });
      ownerId = owner?.id;
    } else if (userRole === 'Maintenance Staff') {
      const staff = await prisma.staffProfile.findFirst({ where: { email: payload.email } });
      const vendor = staff ? null : await prisma.vendor.findFirst({ where: { email: payload.email } });
      staffId = staff?.id || vendor?.id;
    }

    tenantContext.run({
      userId: payload.userId,
      userName: payload.email,
      companyId: payload.companyId || '',
      role: payload.roleName || '',
      tenantId,
      ownerId,
      staffId
    }, () => {
      next();
    });
  } catch (error) {
    return next(error);
  }
}
