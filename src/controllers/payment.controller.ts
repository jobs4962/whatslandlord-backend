import { Response, NextFunction } from 'express';
import { paymentService } from '../services/payment.service';
import { sendSuccess } from '../utils/apiResponse';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { AppError } from '../utils/appError';
import prisma from '../config/database';

export class PaymentController {
  async getAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const payments = await paymentService.getAllPayments(companyId, req.user);
      return sendSuccess({ res, data: payments });
    } catch (error) {
      next(error);
    }
  }

  async processPayment(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const { tenantId, propertyId, unitId, leaseId, invoiceId, invoiceIds, invoiceAllocations } = req.body;

      if (companyId) {
        if (tenantId) {
          const tenant = await prisma.tenant.findFirst({ where: { id: tenantId, companyId } });
          if (!tenant) throw new AppError('Tenant not found.', 404, 'NOT_FOUND');
        }
        if (propertyId) {
          const prop = await prisma.property.findFirst({ where: { id: propertyId, companyId } });
          if (!prop) throw new AppError('Property not found.', 404, 'NOT_FOUND');
        }
        if (unitId) {
          const unit = await prisma.unit.findFirst({ where: { id: unitId, property: { companyId } } });
          if (!unit) throw new AppError('Unit not found.', 404, 'NOT_FOUND');
        }
        if (leaseId) {
          const lease = await prisma.lease.findFirst({ where: { id: leaseId, companyId } });
          if (!lease) throw new AppError('Lease not found.', 404, 'NOT_FOUND');
        }
        const targetInvoiceIds = Array.from(
          new Set([
            ...(invoiceId ? [String(invoiceId)] : []),
            ...(Array.isArray(invoiceIds) ? invoiceIds.map((id: any) => String(id)) : []),
            ...(Array.isArray(invoiceAllocations) ? invoiceAllocations.map((a: any) => String(a?.invoiceId || '')).filter(Boolean) : []),
          ])
        );
        if (targetInvoiceIds.length > 0) {
          const matchedInvoices = await prisma.invoice.findMany({
            where: { id: { in: targetInvoiceIds }, companyId },
            select: { id: true },
          });
          if (matchedInvoices.length !== targetInvoiceIds.length) {
            throw new AppError('One or more selected invoices were not found.', 404, 'NOT_FOUND');
          }
        }
      }

      const payment = await paymentService.processPayment({
        ...req.body,
        companyId,
        userEmail: req.user?.email,
        userRole: req.user?.roleName || (req.user as any)?.role,
      });
      return sendSuccess({ res, statusCode: 201, data: payment });
    } catch (error) {
      next(error);
    }
  }

  async getById(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const id = req.params.id as string;
      const payment = await paymentService.getPaymentById(id, companyId);
      return sendSuccess({ res, data: payment });
    } catch (error) {
      next(error);
    }
  }

  async updatePayment(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const id = req.params.id as string;
      const updatedPayment = await paymentService.updatePayment(id, req.body, companyId);
      return sendSuccess({ res, data: updatedPayment });
    } catch (error) {
      next(error);
    }
  }

  async getActiveGateway(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const propertyId = req.query.propertyId as string | undefined;
      const gateway = await paymentService.getActiveGateway(companyId, propertyId, req.user);
      return sendSuccess({ res, data: gateway });
    } catch (error) {
      next(error);
    }
  }

  async createRazorpayOrder(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const { amount, currency, propertyId } = req.body;
      const order = await paymentService.createRazorpayOrder(Number(amount), currency || 'USD', companyId, propertyId, req.user);
      return sendSuccess({ res, data: order });
    } catch (error) {
      next(error);
    }
  }

  async verifyRazorpayPayment(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const { razorpayOrderId, razorpayPaymentId, razorpaySignature, amount, propertyId } = req.body;
      const result = await paymentService.verifyRazorpayPayment({
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        amount: Number(amount),
        companyId,
        propertyId,
        userEmail: req.user?.email,
        userRole: req.user?.roleName || (req.user as any)?.role,
      });
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async createStripeSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const { amount, propertyId, successUrl, cancelUrl } = req.body;
      const origin = (req.headers.origin as string) || process.env.FRONTEND_URL || 'http://localhost:5173';
      const rawHost = req.get('host') || '';
      const backendOrigin = rawHost ? `${rawHost.includes('railway.app') ? 'https' : req.protocol}://${rawHost}` : '';
      const isMobile = req.body.platform === 'mobile';
      const resolvedSuccessUrl =
        successUrl ||
        (isMobile
          ? `${backendOrigin}/api/v1/auth/hosted-return?action=return&session_id={CHECKOUT_SESSION_ID}`
          : `${origin}/tenant/payments?stripe_status=success&stripe_session_id={CHECKOUT_SESSION_ID}${propertyId ? `&property_id=${encodeURIComponent(propertyId)}` : ''}`);
      const resolvedCancelUrl =
        cancelUrl ||
        (isMobile
          ? `${backendOrigin}/api/v1/auth/hosted-return?action=cancel`
          : `${origin}/tenant/payments?stripe_status=cancelled`);

      const session = await paymentService.createStripeCheckoutSession({
        amount: Number(amount),
        companyId,
        propertyId,
        user: req.user,
        successUrl: resolvedSuccessUrl,
        cancelUrl: resolvedCancelUrl,
      });
      return sendSuccess({ res, data: session });
    } catch (error) {
      next(error);
    }
  }

  async verifyStripePayment(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const { sessionId, propertyId } = req.body;
      const result = await paymentService.verifyStripeSession({
        sessionId,
        companyId,
        propertyId,
        userEmail: req.user?.email,
        userRole: req.user?.roleName || (req.user as any)?.role,
      });
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async createAuthorizeNetToken(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const { amount, propertyId, platform } = req.body;
      const requestOrigin = (req.headers.origin as string) || undefined;
      const rawHost = req.get('host') || '';
      const backendOrigin = rawHost ? `${rawHost.includes('railway.app') ? 'https' : req.protocol}://${rawHost}` : '';
      const result = await paymentService.createAuthorizeNetHostedToken({
        amount: Number(amount),
        companyId,
        propertyId,
        user: req.user,
        platform,
        requestOrigin,
        backendOrigin,
        apiPrefix: '/api/v1',
      });
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async verifyAuthorizeNetPayment(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const { transactionId, amount, propertyId } = req.body;
      const result = await paymentService.verifyAuthorizeNetPayment({
        transactionId,
        amount: Number(amount),
        companyId,
        propertyId,
        userEmail: req.user?.email,
        userRole: req.user?.roleName || (req.user as any)?.role,
      });
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async deletePayment(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const id = req.params.id as string;
      const result = await paymentService.deletePayment(id, companyId);
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }
}

export const paymentController = new PaymentController();
