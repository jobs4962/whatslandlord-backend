import { Request, Response, NextFunction } from 'express';
import { superAdminService } from '../services/superadmin.service';
import { sendSuccess } from '../utils/apiResponse';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import prisma from '../config/database';

export class SuperAdminController {
  // Companies
  async getCompanies(req: Request, res: Response, next: NextFunction) {
    try {
      const list = await superAdminService.getCompanies();
      return sendSuccess({ res, data: list });
    } catch (error) {
      next(error);
    }
  }

  async getCompanyById(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const company = await superAdminService.getCompanyById(id);
      return sendSuccess({ res, data: company });
    } catch (error) {
      next(error);
    }
  }

  async createCompany(req: Request, res: Response, next: NextFunction) {
    try {
      const company = await superAdminService.createCompany({ ...req.body, isSuperadmin: true });
      return sendSuccess({ res, statusCode: 201, data: company });
    } catch (error) {
      next(error);
    }
  }

  async updateCompany(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const company = await superAdminService.updateCompany(id, req.body);
      return sendSuccess({ res, data: company });
    } catch (error) {
      next(error);
    }
  }

  async deleteCompany(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      await superAdminService.deleteCompany(id);
      return sendSuccess({ res, message: 'Company deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  // Company Users
  async getCompanyUsers(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      let companyId = req.user?.roleName === 'Super Admin' ? undefined : req.user?.companyId;
      if (companyId === undefined && !req.user?.companyId && req.user?.email && req.user?.roleName !== 'Super Admin') {
        const dbUser = await prisma.user.findFirst({
          where: { email: req.user.email },
        });
        companyId = dbUser?.companyId || undefined;
      }
      console.log('DEBUG: getCompanyUsers - req.user:', req.user, 'companyId:', companyId);
      const list = await superAdminService.getCompanyUsers(companyId);

      return sendSuccess({ res, data: list });
    } catch (error) {
      next(error);
    }
  }

  async createCompanyUser(req: Request, res: Response, next: NextFunction) {
    try {
      const userRole = (req as AuthenticatedRequest).user?.roleName;
      const callerCompanyId = (req as AuthenticatedRequest).user?.companyId;
      const companyId = userRole === 'Super Admin' ? (req.body.companyId || callerCompanyId) : callerCompanyId;
      const user = await superAdminService.createCompanyUser({
        ...req.body,
        companyId,
      });
      return sendSuccess({ res, statusCode: 201, data: user });
    } catch (error) {
      next(error);
    }
  }

  async updateCompanyUser(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const user = await superAdminService.updateCompanyUser(id, req.body);
      return sendSuccess({ res, data: user, message: 'Manager updated successfully.' });
    } catch (error) {
      next(error);
    }
  }

  async updateCompanyUserPermissions(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const permissions = req.body.permissions || [];
      const result = await superAdminService.updateCompanyUserPermissions(id, permissions);
      return sendSuccess({ res, data: result, message: 'Permissions updated successfully.' });
    } catch (error) {
      next(error);
    }
  }

  async updateCompanyUserStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const user = await superAdminService.updateCompanyUserStatus(id, req.body.status);
      return sendSuccess({ res, data: user });
    } catch (error) {
      next(error);
    }
  }

  async deleteCompanyUser(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      await superAdminService.deleteCompanyUser(id);
      return sendSuccess({ res, message: 'User deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  // Plans
  async getPlans(req: Request, res: Response, next: NextFunction) {
    try {
      const list = await superAdminService.getPlans();
      return sendSuccess({ res, data: list });
    } catch (error) {
      next(error);
    }
  }

  async createPlan(req: Request, res: Response, next: NextFunction) {
    try {
      const plan = await superAdminService.createPlan(req.body);
      return sendSuccess({ res, statusCode: 201, data: plan });
    } catch (error) {
      next(error);
    }
  }

  async updatePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const plan = await superAdminService.updatePlan(id, req.body);
      return sendSuccess({ res, data: plan });
    } catch (error) {
      next(error);
    }
  }

  async deletePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      await superAdminService.deletePlan(id);
      return sendSuccess({ res, message: 'Plan deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  // Invoices
  async getInvoices(req: Request, res: Response, next: NextFunction) {
    try {
      const list = await superAdminService.getInvoices();
      return sendSuccess({ res, data: list });
    } catch (error) {
      next(error);
    }
  }

  async getPaymentLogs(req: Request, res: Response, next: NextFunction) {
    try {
      const logs = await superAdminService.getPaymentLogs();
      return sendSuccess({ res, data: logs });
    } catch (error) {
      next(error);
    }
  }

  async createInvoice(req: Request, res: Response, next: NextFunction) {
    try {
      const invoice = await superAdminService.createInvoice(req.body);
      return sendSuccess({ res, statusCode: 201, data: invoice });
    } catch (error) {
      next(error);
    }
  }

  async processSubscriptionPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await superAdminService.processSubscriptionPayment(req.body);
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async initiateUpgradePayment(req: any, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId || req.body?.companyId;
      if (!companyId) {
        return res.status(400).json({ success: false, message: 'Company context is required.' });
      }
      const { planName, billingCycle, invoiceId, platform } = req.body || {};
      const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const rawHost = req.get('x-forwarded-host') || req.get('host') || '';
      const rawProto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
      const backendOrigin = rawHost ? `${rawHost.includes('railway.app') ? 'https' : rawProto}://${rawHost}` : '';
      const apiPrefix = process.env.API_PREFIX || '/api/v1';

      const result = await superAdminService.initiateCompanyUpgradePayment({
        companyId,
        planName,
        billingCycle,
        invoiceId,
        platform,
        requestOrigin,
        backendOrigin,
        apiPrefix,
      });
      return sendSuccess({ res, data: result, message: 'Upgrade checkout session initialized.' });
    } catch (error) {
      next(error);
    }
  }

  async confirmUpgradePayment(req: any, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId || req.body?.companyId;
      if (!companyId) {
        return res.status(400).json({ success: false, message: 'Company context is required.' });
      }
      const { planName, billingCycle, invoiceId, transactionId, authCode, paymentAttemptId } = req.body || {};
      const result = await superAdminService.completeCompanyUpgradePayment({
        companyId,
        planName,
        billingCycle,
        invoiceId,
        transactionId,
        authCode,
        paymentAttemptId,
      });
      return sendSuccess({ res, data: result, message: result.message });
    } catch (error) {
      next(error);
    }
  }

  async logUpgradeAttempt(req: any, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId || req.body?.companyId;
      const { paymentAttemptId, status, failureReason, transactionId, authCode, planName, billingCycle, amount } = req.body || {};
      const allowedStatus = status === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
      const pricing = await superAdminService.resolvePlanPricing(planName, undefined, false, billingCycle);
      const saved = await superAdminService.recordPaymentAttempt({
        paymentAttemptId,
        companyId: companyId || null,
        email: req.user?.email || 'unknown@example.com',
        planName: pricing.planName,
        planType: pricing.planType,
        amount: typeof amount === 'number' && amount > 0 ? amount : pricing.price,
        status: allowedStatus,
        transactionId: transactionId || null,
        authCode: authCode || null,
        failureReason: failureReason || (allowedStatus === 'CANCELLED' ? 'User cancelled upgrade checkout.' : 'Upgrade payment failed.'),
      });
      return sendSuccess({ res, data: saved });
    } catch (error) {
      next(error);
    }
  }

  async updateInvoiceStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const invoice = await superAdminService.updateInvoiceStatus(id, req.body.status);
      return sendSuccess({ res, data: invoice });
    } catch (error) {
      next(error);
    }
  }

  // Stats
  async getStats(req: Request, res: Response, next: NextFunction) {
    try {
      const stats = await superAdminService.getStats();
      return sendSuccess({ res, data: stats });
    } catch (error) {
      next(error);
    }
  }

  // Settings
  async getSettings(req: Request, res: Response, next: NextFunction) {
    try {
      const settings = await superAdminService.getPlatformSettings();
      return sendSuccess({ res, data: settings });
    } catch (error) {
      next(error);
    }
  }

  async updateSettings(req: Request, res: Response, next: NextFunction) {
    try {
      const settings = await superAdminService.updatePlatformSettings(req.body);
      return sendSuccess({ res, data: settings });
    } catch (error) {
      next(error);
    }
  }

  // Audit Logs
  async getAuditLogs(req: Request, res: Response, next: NextFunction) {
    try {
      const logs = await superAdminService.getAuditLogs();
      return sendSuccess({ res, data: logs });
    } catch (error) {
      next(error);
    }
  }

  async createAuditLog(req: Request, res: Response, next: NextFunction) {
    try {
      const log = await superAdminService.createAuditLog(req.body);
      return sendSuccess({ res, statusCode: 201, data: log });
    } catch (error) {
      next(error);
    }
  }

  // WordPress Inquiries
  async createWordPressInquiry(req: Request, res: Response, next: NextFunction) {
    try {
      const { name, email, phone, subject, message } = req.body;
      if (!name || !email || !phone || !message) {
        return res.status(400).json({ message: 'Name, email, phone, and message are required' });
      }
      const inquiry = await prisma.wordPressInquiry.create({
        data: { name, email, phone, subject, message },
      });
      return sendSuccess({ res, statusCode: 201, data: inquiry, message: 'Inquiry saved successfully' });
    } catch (error) {
      next(error);
    }
  }

  async getWordPressInquiries(req: Request, res: Response, next: NextFunction) {
    try {
      const inquiries = await prisma.wordPressInquiry.findMany({
        orderBy: { createdAt: 'desc' },
      });
      return sendSuccess({ res, data: inquiries });
    } catch (error) {
      next(error);
    }
  }
}

export const superAdminController = new SuperAdminController();
