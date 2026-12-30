import { durableSessions, identity, isPropertySessionActive } from './communicationsSessions';
import { communicationsKeysReady } from '../config/env';
import prisma from '../config/database';
import type { TokenPayload } from '../utils/jwt';
import { AppError } from '../utils/appError';

const deny = () => new AppError('Account unavailable', 403, 'ACTOR_DENIED');

// The authenticated user, organization and role are rechecked for every operation.
export async function communicationsActor(token?: TokenPayload) {
  if (!durableSessions() || !communicationsKeysReady || !token || !token.userId || !token.roleId ||
      token.roleName !== 'Property Manager' || !token.email || !token.companyId || token.isPrimary !== true ||
      typeof token.sid !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(token.sid) ||
      !Number.isSafeInteger(token.exp) || token.exp! * 1000 <= Date.now() ||
      !await isPropertySessionActive(identity(token))) throw deny();
  const {userId, companyId, roleId, email, roleName} = token;
  const [user, member] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: {
      id: true, status: true, email: true, companyId: true, roleId: true,
      role: { select: { name: true } }, company: { select: { id: true, email: true, status: true } },
    }}),
    prisma.companyUser.findUnique({ where: { email }, select: { companyId: true, role: true, status: true } }),
  ]);
  if (!user || user.status !== 'Active' || user.id !== userId || user.email !== email ||
      user.roleId !== roleId || user.role.name !== roleName || user.companyId !== companyId ||
      user.company?.id !== companyId || user.company.status !== 'Active') throw deny();
  const owner = user.company.email.trim().toLowerCase() === email.trim().toLowerCase();
  if ((!owner && !member) || (member && (member.companyId !== companyId ||
      member.status !== 'Active' || (member.role !== roleName && !(owner && member.role === 'Admin'))))) {
    throw deny();
  }
  return Object.freeze({ userId, companyId, roleId, email, roleName, isPrimary: true,
    sessionId: token.sid, exp: token.exp! });
}
