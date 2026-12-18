import { Response, NextFunction } from 'express';
import { integrationService } from '../services/integration.service';
import { sendSuccess } from '../utils/apiResponse';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { AppError } from '../utils/appError';

const ALLOWED_INTEGRATION_ROLES = ['Property Manager', 'Co-Manager', 'Admin', 'Super Admin'];

function assertIntegrationManagerAccess(req: AuthenticatedRequest): string {
  const companyId = req.user?.companyId;
  if (!companyId) {
    throw new AppError('Unauthorized: Company ID not found.', 401, 'UNAUTHORIZED');
  }
  const role = req.user?.roleName || (req.user as any)?.role || '';
  if (!ALLOWED_INTEGRATION_ROLES.includes(role)) {
    throw new AppError('Forbidden: Only Property Managers or Admins can manage integrations.', 403, 'FORBIDDEN');
  }
  return companyId;
}

export class IntegrationController {
  async getAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = assertIntegrationManagerAccess(req);

      const integrations = await integrationService.getCompanyIntegrations(companyId);
      return sendSuccess({ res, data: integrations });
    } catch (error) {
      next(error);
    }
  }

  async update(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = assertIntegrationManagerAccess(req);

      const { provider, accountSid, senderId, authToken, status } = req.body;
      if (!provider || !['TWILIO', 'WHATSAPP', 'STRIPE', 'AUTHORIZE_NET', 'RAZORPAY', 'SENDGRID'].includes(provider)) {
        throw new AppError('Bad Request: Invalid integration provider.', 400, 'BAD_REQUEST');
      }

      const updated = await integrationService.updateCompanyIntegration(companyId, provider, {
        accountSid,
        senderId,
        authToken,
        status,
      });

      return sendSuccess({
        res,
        message: `${provider} integration saved successfully.`,
        data: {
          provider: updated.provider,
          status: updated.status,
          accountSid: updated.accountSid,
          senderId: updated.senderId,
        }
      });
    } catch (error) {
      next(error);
    }
  }

  async test(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = assertIntegrationManagerAccess(req);

      const { provider, accountSid, senderId, authToken } = req.body;
      if (!provider || !['TWILIO', 'WHATSAPP', 'STRIPE', 'AUTHORIZE_NET', 'RAZORPAY', 'SENDGRID'].includes(provider)) {
        throw new AppError('Bad Request: Invalid integration provider.', 400, 'BAD_REQUEST');
      }

      const isPayment = ['STRIPE', 'AUTHORIZE_NET', 'RAZORPAY'].includes(provider);
      const isSendgrid = provider === 'SENDGRID';
      if (isSendgrid ? !senderId || !authToken : isPayment ? !accountSid || !authToken : !accountSid || !senderId || !authToken) {
        throw new AppError('Bad Request: Missing validation credentials.', 400, 'BAD_REQUEST');
      }

      const testResult = await integrationService.testCredentials(provider, {
        accountSid: accountSid || '',
        senderId: senderId || 'N/A',
        authToken,
        companyId,
      });

      return sendSuccess({
        res,
        statusCode: testResult.success ? 200 : 400,
        message: testResult.message,
        data: { success: testResult.success }
      });
    } catch (error) {
      next(error);
    }
  }
}

export const integrationController = new IntegrationController();
