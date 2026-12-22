"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.paymentController = exports.PaymentController = void 0;
const payment_service_1 = require("../services/payment.service");
const apiResponse_1 = require("../utils/apiResponse");
const appError_1 = require("../utils/appError");
const database_1 = __importDefault(require("../config/database"));
class PaymentController {
    async getAll(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const payments = await payment_service_1.paymentService.getAllPayments(companyId, req.user);
            return (0, apiResponse_1.sendSuccess)({ res, data: payments });
        }
        catch (error) {
            next(error);
        }
    }
    async processPayment(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const { tenantId, propertyId, unitId, leaseId, invoiceId, invoiceIds, invoiceAllocations } = req.body;
            if (companyId) {
                if (tenantId) {
                    const tenant = await database_1.default.tenant.findFirst({ where: { id: tenantId, companyId } });
                    if (!tenant)
                        throw new appError_1.AppError('Tenant not found.', 404, 'NOT_FOUND');
                }
                if (propertyId) {
                    const prop = await database_1.default.property.findFirst({ where: { id: propertyId, companyId } });
                    if (!prop)
                        throw new appError_1.AppError('Property not found.', 404, 'NOT_FOUND');
                }
                if (unitId) {
                    const unit = await database_1.default.unit.findFirst({ where: { id: unitId, property: { companyId } } });
                    if (!unit)
                        throw new appError_1.AppError('Unit not found.', 404, 'NOT_FOUND');
                }
                if (leaseId) {
                    const lease = await database_1.default.lease.findFirst({ where: { id: leaseId, companyId } });
                    if (!lease)
                        throw new appError_1.AppError('Lease not found.', 404, 'NOT_FOUND');
                }
                const targetInvoiceIds = Array.from(new Set([
                    ...(invoiceId ? [String(invoiceId)] : []),
                    ...(Array.isArray(invoiceIds) ? invoiceIds.map((id) => String(id)) : []),
                    ...(Array.isArray(invoiceAllocations) ? invoiceAllocations.map((a) => String(a?.invoiceId || '')).filter(Boolean) : []),
                ]));
                if (targetInvoiceIds.length > 0) {
                    const matchedInvoices = await database_1.default.invoice.findMany({
                        where: { id: { in: targetInvoiceIds }, companyId },
                        select: { id: true },
                    });
                    if (matchedInvoices.length !== targetInvoiceIds.length) {
                        throw new appError_1.AppError('One or more selected invoices were not found.', 404, 'NOT_FOUND');
                    }
                }
            }
            const payment = await payment_service_1.paymentService.processPayment({
                ...req.body,
                companyId,
                userEmail: req.user?.email,
                userRole: req.user?.roleName || req.user?.role,
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: payment });
        }
        catch (error) {
            next(error);
        }
    }
    async getById(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const id = req.params.id;
            const payment = await payment_service_1.paymentService.getPaymentById(id, companyId);
            return (0, apiResponse_1.sendSuccess)({ res, data: payment });
        }
        catch (error) {
            next(error);
        }
    }
    async updatePayment(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const id = req.params.id;
            const updatedPayment = await payment_service_1.paymentService.updatePayment(id, req.body, companyId);
            return (0, apiResponse_1.sendSuccess)({ res, data: updatedPayment });
        }
        catch (error) {
            next(error);
        }
    }
    async getActiveGateway(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const propertyId = req.query.propertyId;
            const gateway = await payment_service_1.paymentService.getActiveGateway(companyId, propertyId, req.user);
            return (0, apiResponse_1.sendSuccess)({ res, data: gateway });
        }
        catch (error) {
            next(error);
        }
    }
    async createRazorpayOrder(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const { amount, currency, propertyId } = req.body;
            const order = await payment_service_1.paymentService.createRazorpayOrder(Number(amount), currency || 'USD', companyId, propertyId, req.user);
            return (0, apiResponse_1.sendSuccess)({ res, data: order });
        }
        catch (error) {
            next(error);
        }
    }
    async verifyRazorpayPayment(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const { razorpayOrderId, razorpayPaymentId, razorpaySignature, amount, propertyId } = req.body;
            const result = await payment_service_1.paymentService.verifyRazorpayPayment({
                razorpayOrderId,
                razorpayPaymentId,
                razorpaySignature,
                amount: Number(amount),
                companyId,
                propertyId,
                userEmail: req.user?.email,
                userRole: req.user?.roleName || req.user?.role,
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: result });
        }
        catch (error) {
            next(error);
        }
    }
    async createStripeSession(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const { amount, propertyId, successUrl, cancelUrl } = req.body;
            const origin = req.headers.origin || process.env.FRONTEND_URL || 'http://localhost:5173';
            const rawHost = req.get('host') || '';
            const backendOrigin = rawHost ? `${rawHost.includes('railway.app') ? 'https' : req.protocol}://${rawHost}` : '';
            const isMobile = req.body.platform === 'mobile';
            const resolvedSuccessUrl = successUrl ||
                (isMobile
                    ? `${backendOrigin}/api/v1/auth/hosted-return?action=return&session_id={CHECKOUT_SESSION_ID}`
                    : `${origin}/tenant/payments?stripe_status=success&stripe_session_id={CHECKOUT_SESSION_ID}${propertyId ? `&property_id=${encodeURIComponent(propertyId)}` : ''}`);
            const resolvedCancelUrl = cancelUrl ||
                (isMobile
                    ? `${backendOrigin}/api/v1/auth/hosted-return?action=cancel`
                    : `${origin}/tenant/payments?stripe_status=cancelled`);
            const session = await payment_service_1.paymentService.createStripeCheckoutSession({
                amount: Number(amount),
                companyId,
                propertyId,
                user: req.user,
                successUrl: resolvedSuccessUrl,
                cancelUrl: resolvedCancelUrl,
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: session });
        }
        catch (error) {
            next(error);
        }
    }
    async verifyStripePayment(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const { sessionId, propertyId } = req.body;
            const result = await payment_service_1.paymentService.verifyStripeSession({
                sessionId,
                companyId,
                propertyId,
                userEmail: req.user?.email,
                userRole: req.user?.roleName || req.user?.role,
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: result });
        }
        catch (error) {
            next(error);
        }
    }
    async createAuthorizeNetToken(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const { amount, propertyId, platform } = req.body;
            const requestOrigin = req.headers.origin || undefined;
            const rawHost = req.get('host') || '';
            const backendOrigin = rawHost ? `${rawHost.includes('railway.app') ? 'https' : req.protocol}://${rawHost}` : '';
            const result = await payment_service_1.paymentService.createAuthorizeNetHostedToken({
                amount: Number(amount),
                companyId,
                propertyId,
                user: req.user,
                platform,
                requestOrigin,
                backendOrigin,
                apiPrefix: '/api/v1',
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: result });
        }
        catch (error) {
            next(error);
        }
    }
    async verifyAuthorizeNetPayment(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const { transactionId, amount, propertyId } = req.body;
            const result = await payment_service_1.paymentService.verifyAuthorizeNetPayment({
                transactionId,
                amount: Number(amount),
                companyId,
                propertyId,
                userEmail: req.user?.email,
                userRole: req.user?.roleName || req.user?.role,
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: result });
        }
        catch (error) {
            next(error);
        }
    }
    async deletePayment(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const id = req.params.id;
            const result = await payment_service_1.paymentService.deletePayment(id, companyId);
            return (0, apiResponse_1.sendSuccess)({ res, data: result });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.PaymentController = PaymentController;
exports.paymentController = new PaymentController();
