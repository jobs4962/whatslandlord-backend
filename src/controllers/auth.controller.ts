import { Request, Response, NextFunction } from 'express';
import { authService } from '../services/auth.service';
import { superAdminService } from '../services/superadmin.service';
import { authorizeNetService } from '../services/authorizeNet.service';
import { sendSuccess } from '../utils/apiResponse';
import prisma from '../config/database';
import { AppError } from '../utils/appError';
import { ensureRole } from '../utils/roleHelper';
import { recordSmsConsent } from '../utils/smsConsentHelper';
import bcrypt from 'bcrypt';

export class AuthController {
  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, password } = req.body;
      const result = await authService.login(email, password);
      return sendSuccess({ res, data: result, message: 'Authentication successful.' });
    } catch (error) {
      next(error);
    }
  }

  async register(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await superAdminService.createCompany(req.body);
      return sendSuccess({ res, statusCode: 201, data: result, message: 'Registration successful.' });
    } catch (error) {
      next(error);
    }
  }

  async refresh(req: Request, res: Response, next: NextFunction) {
    try {
      const { refreshToken } = req.body;
      const result = await authService.refreshToken(refreshToken);
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async getSessionStatus(req: any, res: Response, next: NextFunction) {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        throw new AppError('Authentication credentials are required.', 401, 'UNAUTHORIZED');
      }
      const result = await authService.getSessionStatus(userId);
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async changePassword(req: any, res: Response, next: NextFunction) {
    try {
      const { currentPassword, newPassword } = req.body;
      const userEmail = req.user?.email;
      const userId = req.user?.userId;
      const result = await authService.changePassword(userEmail, currentPassword, newPassword, userId);
      return sendSuccess({ res, data: result, message: 'Password changed successfully.' });
    } catch (error) {
      next(error);
    }
  }

  async updateLanguage(req: any, res: Response, next: NextFunction) {
    try {
      const result = await authService.updateLanguage(req.user?.userId, req.body?.language);
      return sendSuccess({ res, data: result, message: 'Language updated.' });
    } catch (error) {
      next(error);
    }
  }

  async getPublicPlans(req: Request, res: Response, next: NextFunction) {
    try {
      const plans = await superAdminService.getPlans();
      return sendSuccess({ res, data: plans });
    } catch (error) {
      next(error);
    }
  }

  async createHostedPayment(req: Request, res: Response, next: NextFunction) {
    let attemptId: string | undefined;
    try {
      const { amount, planName, billingCycle, planType, description, email, companyName, contactName, phone, address } = req.body;
      const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

      if (normalizedEmail) {
        const existingCompany = await prisma.company.findFirst({ where: { email: normalizedEmail } });
        if (existingCompany) {
          throw new AppError('Email address is already registered with a company. Please sign in instead.', 400, 'DUPLICATE_EMAIL');
        }
        const existingUser = await prisma.user.findFirst({ where: { email: normalizedEmail } });
        if (existingUser && existingUser.companyId) {
          const userCompany = await prisma.company.findUnique({ where: { id: existingUser.companyId } });
          if (userCompany) {
            throw new AppError('Email address is already registered with a company. Please sign in instead.', 400, 'DUPLICATE_EMAIL');
          }
        }
      }

      const pricing = await superAdminService.resolvePlanPricing(planName, amount, false, billingCycle || planType);
      if (pricing.isFreeTrial || pricing.price <= 0) {
        throw new AppError('Selected plan does not require gateway payment.', 400, 'FREE_TRIAL_NO_PAYMENT');
      }

      const initialLog = await superAdminService.recordPaymentAttempt({
        companyName,
        contactName,
        email: normalizedEmail || 'pending-checkout@example.com',
        phone,
        address,
        planName: pricing.planName,
        planType: pricing.planType,
        amount: pricing.price,
        status: 'INITIATED',
      });
      attemptId = initialLog.id;

      const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const isMobile = req.body?.platform === 'mobile';
      const rawHost = req.get('x-forwarded-host') || req.get('host') || '';
      const rawProto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
      const backendOrigin = rawHost ? `${rawHost.includes('railway.app') ? 'https' : rawProto}://${rawHost}` : '';
      const apiPrefix = process.env.API_PREFIX || '/api/v1';

      const useBackendCommunicator = isMobile || (!process.env.FRONTEND_URL && !requestOrigin);
      const result = await authorizeNetService.getHostedPaymentToken({
        amount: pricing.price,
        planName: pricing.planName,
        description: description || `SaaS Subscription Plan: ${pricing.planName}`,
        returnBaseUrl: process.env.FRONTEND_URL || requestOrigin,
        ...(useBackendCommunicator && backendOrigin
          ? {
              communicatorUrl: `${backendOrigin}${apiPrefix}/auth/iframe-communicator`,
              returnUrl: `${backendOrigin}${apiPrefix}/auth/hosted-return?action=return`,
              cancelUrl: `${backendOrigin}${apiPrefix}/auth/hosted-return?action=cancel`,
            }
          : {}),
      });

      return sendSuccess({
        res,
        data: {
          ...result,
          amount: pricing.price,
          planName: pricing.planName,
          paymentAttemptId: attemptId,
        },
        message: 'Hosted payment token generated successfully.',
      });
    } catch (error: any) {
      if (attemptId) {
        await superAdminService.recordPaymentAttempt({
          paymentAttemptId: attemptId,
          email: (req.body?.email || 'unknown@example.com').toString().trim().toLowerCase(),
          planName: req.body?.planName || 'Monthly Plan',
          amount: Number(req.body?.amount) || 15,
          status: 'FAILED',
          failureReason: error?.message || 'Failed to initiate hosted payment session.',
        }).catch(() => {});
      }
      next(error);
    }
  }

  async iframeCommunicator(req: Request, res: Response) {
    res.removeHeader('X-Frame-Options');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors *;"
    );
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!DOCTYPE html>
<html>
<head>
  <title>Authorize.Net IFrame Communicator</title>
  <script type="text/javascript">
    function callParentFunction(str) {
      if (!str) return;
      try {
        if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
          window.ReactNativeWebView.postMessage(str);
        }
      } catch (err) {}
      try {
        if (window.parent && window.parent.parent && window.parent.parent.AuthorizeNetIFrame) {
          window.parent.parent.AuthorizeNetIFrame.onReceiveCommunication(str);
          return;
        }
      } catch (err) {}
      try {
        if (window.parent && window.parent.parent && window.parent.parent.postMessage) {
          window.parent.parent.postMessage(str, "*");
          return;
        }
      } catch (err) {}
      try {
        if (window.parent && window.parent.postMessage) {
          window.parent.postMessage(str, "*");
        }
      } catch (err) {}
    }

    function receiveMessage(e) {
      if (e && e.data) {
        callParentFunction(e.data);
      }
    }

    if (window.addEventListener) {
      window.addEventListener("message", receiveMessage, false);
      window.addEventListener("hashchange", function () {
        if (window.location.hash && window.location.hash.length > 1) {
          callParentFunction(window.location.hash.substring(1));
        }
      }, false);
    }

    if (window.location.hash && window.location.hash.length > 1) {
      callParentFunction(window.location.hash.substring(1));
    }
  </script>
</head>
<body></body>
</html>`);
  }

  async hostedReturn(req: Request, res: Response) {
    res.removeHeader('X-Frame-Options');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors *;"
    );
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const action = req.query?.action === 'cancel' ? 'cancel' : 'return';
    return res.send(`<!DOCTYPE html>
<html>
<head><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head>
<body style="font-family: -apple-system, sans-serif; display:flex; align-items:center; justify-content:center; height:100vh; margin:0; color:#334155;">
  <p>${action === 'cancel' ? 'Returning to registration form...' : 'Payment response received...'}</p>
  <script>
    if (${JSON.stringify(action)} === 'cancel') {
      try {
        if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage('action=cancel');
        if (window.parent && window.parent.AuthorizeNetIFrame) window.parent.AuthorizeNetIFrame.onReceiveCommunication('action=cancel');
        if (window.parent && window.parent.postMessage) window.parent.postMessage('action=cancel', '*');
      } catch (e) {}
    }
  </script>
</body>
</html>`);
  }

  async logPaymentAttempt(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        paymentAttemptId,
        status,
        failureReason,
        transactionId,
        authCode,
        email,
        companyName,
        contactName,
        phone,
        address,
        planName,
        billingCycle,
        planType,
      } = req.body;

      const allowedStatus = status === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
      const pricing = await superAdminService.resolvePlanPricing(planName, undefined, false, billingCycle || planType);

      const saved = await superAdminService.recordPaymentAttempt({
        paymentAttemptId,
        companyName,
        contactName,
        email: (email || 'unknown@example.com').toString().trim().toLowerCase(),
        phone,
        address,
        planName: pricing.planName,
        planType: pricing.planType,
        amount: pricing.price,
        status: allowedStatus,
        transactionId: transactionId || null,
        authCode: authCode || null,
        failureReason: failureReason || (allowedStatus === 'CANCELLED' ? 'User cancelled payment checkout.' : 'Payment failed at gateway.'),
      });

      return sendSuccess({ res, data: saved, message: 'Payment attempt logged.' });
    } catch (error) {
      next(error);
    }
  }

  async getPublicProperties(req: Request, res: Response, next: NextFunction) {
    try {
      const properties = await prisma.property.findMany({
        select: {
          id: true,
          name: true,
          companyId: true,
          address: true,
          imageUrl: true,
          owner: {
            select: {
              name: true,
            },
          },
          units: {
            where: {
              status: {
                in: ['Vacant', 'Vacant_Needs_Preparation'],
              },
            },
            select: {
              id: true,
              unitNumber: true,
              rentAmount: true,
              status: true,
              bedrooms: true,
              bathrooms: true,
            },
          },
        },
      });
      return sendSuccess({ res, data: properties });
    } catch (error) {
      next(error);
    }
  }

  async tenantSignup(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        firstName,
        lastName,
        email,
        phone,
        password,
        companyId,
        property,
        unitId,
        unitNumber,
        dob,
        nationality,
        idType,
        idNumber,
        emergencyName,
        emergencyRelationship,
        emergencyPhone,
        employer,
        position,
        monthlyIncome,
        employmentStatus,
        currentAddress,
        budget,
        moveInDate,
        notes,
        priority,
      } = req.body;

      if (!firstName || !lastName || !email || !phone || !password || !companyId) {
        throw new AppError('Required parameters are missing (name, email, phone, password, and companyId are required).', 400, 'BAD_REQUEST');
      }

      const result = await prisma.$transaction(async (tx) => {
        const existingUser = await tx.user.findUnique({ where: { email } });
        if (existingUser) {
          throw new AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL');
        }

        const passwordHash = await bcrypt.hash(password, 12);

        const role = await ensureRole('Tenant');

        const tenant = await tx.tenant.create({
          data: {
            firstName,
            lastName,
            email,
            phone,
            unitId: unitId || null,
            status: 'Pending',
            companyId,
            dob: dob || null,
            nationality: nationality || null,
            idType: idType || null,
            idNumber: idNumber || null,
            emergencyName: emergencyName || null,
            emergencyRelationship: emergencyRelationship || null,
            emergencyPhone: emergencyPhone || null,
            employer: employer || null,
            position: position || null,
            monthlyIncome: monthlyIncome ? Number(monthlyIncome) : null,
            employmentStatus: employmentStatus || null,
            currentAddress: currentAddress || null,
          },
        });

        await tx.user.create({
          data: {
            email,
            passwordHash,
            firstName,
            lastName,
            phone: phone || null,
            roleId: role.id,
            companyId,
            status: 'Active',
          },
        });

        const resolvedName = [firstName, lastName].filter(Boolean).join(' ') || 'Unnamed Lead';
        const unitDetail = unitNumber ? `Unit: ${unitNumber}` : '';
        const combinedNotes = [unitDetail, notes].filter(Boolean).join(' | ');

        const lead = await tx.crmLead.create({
          data: {
            name: resolvedName,
            email,
            phone,
            source: 'Portal',
            status: 'New',
            budget: budget ? Number(budget) : null,
            moveInDate: moveInDate || null,
            priority: priority || 'Medium',
            notes: combinedNotes || null,
            property: property ? (unitNumber ? `${property} · Unit ${unitNumber}` : property) : null,
            companyId,
          },
        });

        return { tenant, lead };
      });

      if (result.tenant?.id) {
        const rawOptIn = req.body?.smsOptIn;
        const optedIn = rawOptIn === true || rawOptIn === 'true' || rawOptIn === 1 || rawOptIn === '1';
        await recordSmsConsent({
          tenantId: result.tenant.id,
          companyId,
          phoneNumber: result.tenant.phone || phone || null,
          optedIn,
          consentSource: 'tenant_signup',
          origin: 'tenant_signup',
        }).catch((err) => {
          console.error('[Tenant Signup SMS Consent Record] Error:', err);
        });
      }

      return sendSuccess({ res, statusCode: 201, data: result, message: 'Tenant signup and application submitted successfully.' });
    } catch (error) {
      next(error);
    }
  }

  async checkEmailAvailability(req: Request, res: Response, next: NextFunction) {
    try {
      const { email } = req.body;
      if (!email) {
        throw new AppError('Email is required', 400, 'BAD_REQUEST');
      }

      const emailLower = email.toLowerCase();

      const existingUser = await prisma.user.findFirst({
        where: { email: emailLower },
      });

      const existingTenant = await prisma.tenant.findFirst({
        where: { email: emailLower },
      });

      const exists = !!(existingUser || existingTenant);

      return sendSuccess({
        res,
        data: { exists },
      });
    } catch (error) {
      next(error);
    }
  }
}

export const authController = new AuthController();


