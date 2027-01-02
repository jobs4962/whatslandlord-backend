import { durableSessions, identity, isPropertySessionActive, recordPropertySession,
  revokePropertySession } from './communicationsSessions';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import prisma from '../config/database';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from '../utils/jwt';
import { AppError } from '../utils/appError';
import { ensureRole } from '../utils/roleHelper';

export function computeCompanySubscriptionState(compObj: any) {
  let isTrialExpired = false;
  let isInGracePeriod = false;
  let isAccessBlocked = false;

  if (!compObj) {
    return {
      isTrialExpired,
      isInGracePeriod,
      isAccessBlocked,
      planName: null,
      planType: 'FREE_TRIAL',
      maxProperties: 999999,
      maxUnits: 999999,
      trialEndsAt: null,
      planEndsAt: null,
      graceEndsAt: null,
    };
  }

  const now = new Date();
  const pName = (compObj.planName || '').toLowerCase();
  const pType =
    compObj.planType ||
    (pName.includes('trial') || pName.includes('free')
      ? 'FREE_TRIAL'
      : pName.includes('yearly') || pName.includes('annual')
      ? 'YEARLY'
      : 'MONTHLY');

  const planEndsAt = compObj.planEndsAt
    ? new Date(compObj.planEndsAt)
    : compObj.trialEndsAt
    ? new Date(compObj.trialEndsAt)
    : null;
  const graceEndsAt = compObj.graceEndsAt
    ? new Date(compObj.graceEndsAt)
    : planEndsAt && pType !== 'FREE_TRIAL'
    ? new Date(planEndsAt.getTime() + 7 * 24 * 60 * 60 * 1000)
    : null;

  if (pType === 'FREE_TRIAL') {
    if (planEndsAt && now > planEndsAt) {
      isTrialExpired = true;
      isAccessBlocked = true; // Free trial has 0 extension
    }
  } else {
    // Paid Plan (Monthly or Yearly)
    if (planEndsAt && now > planEndsAt) {
      if (graceEndsAt && now <= graceEndsAt) {
        isInGracePeriod = true;
        isAccessBlocked = false; // Grace period active: 1 week extension allowed with warning banner
      } else {
        isAccessBlocked = true; // Grace period ended: Service OFF
      }
    }
  }

  return {
    isTrialExpired,
    isInGracePeriod,
    isAccessBlocked,
    planName: compObj.planName || null,
    planType: compObj.planType || pType,
    maxProperties: compObj.maxProperties || 999999,
    maxUnits: compObj.maxUnits || 999999,
    trialEndsAt: compObj.trialEndsAt || compObj.planEndsAt || null,
    planEndsAt: compObj.planEndsAt || compObj.trialEndsAt || null,
    graceEndsAt: compObj.graceEndsAt || null,
  };
}

export const SUPPORTED_LANGUAGES = ['en', 'es', 'de'];

export class AuthService {
  /** null = user never chose a language; undefined = preference could not be read. */
  private async getLanguage(userId: string): Promise<string | null | undefined> {
    try {
      const row = await prisma.user.findUnique({ where: { id: userId }, select: { language: true } });
      return row?.language ?? null;
    } catch {
      return undefined; // A display preference must never block login
    }
  }

  async updateLanguage(userId: string | undefined, language: unknown) {
    if (!userId) {
      throw new AppError('Authentication credentials are required.', 401, 'UNAUTHORIZED');
    }
    if (typeof language !== 'string' || !SUPPORTED_LANGUAGES.includes(language)) {
      throw new AppError('Unsupported language.', 400, 'BAD_REQUEST');
    }
    await prisma.user.update({ where: { id: userId }, data: { language }, select: { id: true } });
    return { language };
  }

  async login(email: string, pass: string) {
    let user = await prisma.user.findUnique({
      where: { email },
      include: { role: true, company: true },
    });



    if (!user) {
      throw new AppError('Invalid credentials provided.', 401, 'INVALID_CREDENTIALS');
    }

    if (user.status !== 'Active') {
      throw new AppError('Your account has been deactivated. Please contact support.', 403, 'USER_DEACTIVATED');
    }

    if (user.companyId && user.company) {
      if (user.company.status !== 'Active') {
        throw new AppError('Your company account is suspended. Please contact support.', 403, 'COMPANY_SUSPENDED');
      }
    }

    const isValidPassword = await bcrypt.compare(pass, user.passwordHash).catch(() => false);

    if (!isValidPassword) {
      throw new AppError('Invalid credentials provided.', 401, 'INVALID_CREDENTIALS');
    }

    const compObj = user.company as any;
    const subState = computeCompanySubscriptionState(compObj);
    const { isTrialExpired, isInGracePeriod, isAccessBlocked } = subState;

    if (compObj) {
      // If subscription is blocked AND user is NOT Property Manager or SuperAdmin (e.g. Tenant, Owner, Staff), block login completely!
      const roleName = user.role?.name || '';
      if (isAccessBlocked && roleName !== 'Property Manager' && roleName !== 'Super Admin' && roleName !== 'Admin') {
        throw new AppError('Your company subscription has expired. Please contact your Property Manager to renew.', 403, 'COMPANY_SUBSCRIPTION_EXPIRED');
      }
    }

    const isPrimary = Boolean(
      (compObj && compObj.email && compObj.email.trim().toLowerCase() === user.email.trim().toLowerCase()) ||
      (!user.role?.name?.startsWith('Co-Manager') && (user.role?.name === 'Property Manager' || (user as any).isPrimary === true))
    );
    let finalRoleName = user.role?.name || '';
    if (isPrimary) {
      finalRoleName = 'Property Manager';
      if (user.role?.name !== 'Property Manager') {
        const pmRole = await ensureRole('Property Manager');
        await prisma.user.update({
          where: { id: user.id },
          data: { roleId: pmRole.id }
        }).catch(() => {});
      }
    } else if (finalRoleName.startsWith('Co-Manager') || finalRoleName === 'Co-Manager') {
      finalRoleName = 'Co-Manager';
    } else if (!finalRoleName) {
      finalRoleName = user.companyId ? 'Property Manager' : 'Super Admin';
    }

    const payload = {
      ...(durableSessions() && user.companyId && ((finalRoleName === 'Property Manager' && isPrimary) ||
        ((process.env.WL_RESIDENT_SMS_CARE === 'enabled' || process.env.WL_MESSAGE_PUSH === 'enabled' ||
          process.env.WL_TENANT_CHAT_SESSIONS === 'enabled') && finalRoleName === 'Tenant' && !isPrimary))
        ? { sid: randomUUID() } : {}),
      userId: user.id,
      email: user.email,
      roleId: user.roleId,
      roleName: finalRoleName,
      isPrimary,
      companyId: user.companyId || undefined,
    };

    const accessToken = generateAccessToken(payload);
    const refreshToken = generateRefreshToken(payload);
    if (payload.sid) await recordPropertySession(verifyRefreshToken(refreshToken));

    let permissionsList = null;
    if (!isPrimary && user.roleId) {
      permissionsList = await prisma.permission.findMany({
        where: { roleId: user.roleId },
      });
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        roleId: user.roleId,
        roleName: finalRoleName,
        language: await this.getLanguage(user.id),
        isPrimary,
        permissions: permissionsList,
        companyId: user.companyId,
        companyName: compObj?.name || null,
        planName: compObj?.planName || null,
        planType: compObj?.planType || 'FREE_TRIAL',
        maxProperties: compObj?.maxProperties || 999999,
        maxUnits: compObj?.maxUnits || 999999,
        trialEndsAt: compObj?.trialEndsAt || compObj?.planEndsAt || null,
        planEndsAt: compObj?.planEndsAt || compObj?.trialEndsAt || null,
        graceEndsAt: compObj?.graceEndsAt || null,
        isTrialExpired,
        isInGracePeriod,
        isAccessBlocked,
      },
      accessToken,
      refreshToken,
    };
  }

  async getSessionStatus(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { role: true, company: true },
    });

    if (!user || user.status !== 'Active') {
      return {
        forceLogout: true,
        reason: 'Your account has been deactivated. Please contact support.',
      };
    }

    if (user.companyId && user.company && user.company.status !== 'Active') {
      return {
        forceLogout: true,
        reason: 'Your company account is suspended. Please contact support.',
      };
    }

    const subState = computeCompanySubscriptionState(user.company);
    const roleName = user.role?.name || '';
    const isManagerOrAdmin = roleName === 'Property Manager' || roleName === 'Super Admin' || roleName === 'Admin';

    if (subState.isAccessBlocked && !isManagerOrAdmin) {
      return {
        ...subState,
        forceLogout: true,
        reason: 'Your company subscription has expired. Please contact your Property Manager to renew.',
      };
    }

    return {
      ...subState,
      language: await this.getLanguage(user.id),
      forceLogout: false,
    };
  }

  async refreshToken(token: string) {
    if (!token) throw new AppError('Refresh token required.', 400, 'BAD_REQUEST');
    try {
      const decoded = verifyRefreshToken(token);
      if (decoded.sid) {
        const actor = identity(decoded);
        if (!await isPropertySessionActive(actor, decoded.roleName)) {
          await revokePropertySession(actor);
          throw new AppError('Session unavailable', 401, 'SESSION_REVOKED');
        }
      }
      const newAccessToken = generateAccessToken({
        sid: decoded.sid,
        isPrimary: decoded.isPrimary,
        userId: decoded.userId,
        email: decoded.email,
        roleId: decoded.roleId,
        roleName: decoded.roleName,
        companyId: decoded.companyId,
      });
      return { accessToken: newAccessToken };
    } catch (err: any) {
      throw new AppError('Invalid or expired refresh token.', 401, 'UNAUTHORIZED');
    }
  }

  async changePassword(userEmail: string | undefined, currentPass: string, newPass: string, userId?: string) {
    if (!userEmail && !userId) {
      throw new AppError('Authentication credentials are required.', 401, 'UNAUTHORIZED');
    }
    if (!currentPass) {
      throw new AppError('Current password is required.', 400, 'BAD_REQUEST');
    }
    if (!newPass || newPass.length < 6) {
      throw new AppError('New password must be at least 6 characters.', 400, 'BAD_REQUEST');
    }

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          ...(userId ? [{ id: userId }] : []),
          ...(userEmail ? [{ email: userEmail }, { email: userEmail.trim().toLowerCase() }] : []),
        ],
      },
    });

    if (!user) {
      throw new AppError('User not found.', 404, 'NOT_FOUND');
    }

    const isPasswordValid = await bcrypt.compare(currentPass, user.passwordHash);
    if (!isPasswordValid) {
      throw new AppError('Incorrect current password.', 400, 'INVALID_PASSWORD');
    }

    const hashedPassword = await bcrypt.hash(newPass, 10);

    await prisma.$transaction(async tx => {
      await tx.user.update({ where: { id: user.id }, data: { passwordHash: hashedPassword } });
      if (durableSessions()) await tx.$executeRaw`UPDATE wl_property_sessions
        SET state='REVOKING' WHERE userId=${user.id} AND state='ACTIVE'`;
    });

    return { message: 'Password updated successfully in database.' };
  }
}

export const authService = new AuthService();
