import prisma from '../config/database';
import { authorizeNetService } from './authorizeNet.service';
import { AppError } from '../utils/appError';
import { decrypt } from '../utils/crypto';
import { whatsappService } from './whatsapp.service';
import * as crypto from 'crypto';
import { getNewYorkDateStr } from './billingAutomation.service';
import { getSoftDeletedSets, isDeletedUnitRecord } from '../utils/restoreBinFilter';
import {
  ensurePaymentAllocationsTable,
  getAllocationsForPayments,
  buildResolvedAllocations,
  applyAllocationsToSelectedInvoicesOnly,
  revertExplicitAllocationsForPayment,
  applyUnlinkedSinglePaymentToInvoices,
  InvoiceAllocationInput,
} from './invoiceReconciliation.service';


type SupportedPaymentProvider = 'RAZORPAY' | 'STRIPE' | 'AUTHORIZE_NET';

export class PaymentService {
  /** Maps UI/display payment method strings into valid Prisma PaymentMethod enum values. */
  private normalizePaymentMethod(rawMethod?: any): string {
    const raw = String(rawMethod || 'ACH').trim();
    const compact = raw.toLowerCase().replace(/[\s_-]/g, '');
    const map: Record<string, string> = {
      ach: 'ACH',
      achdirect: 'ACH',
      creditcard: 'CreditCard',
      debitcard: 'DebitCard',
      banktransfer: 'BankTransfer',
      bankwire: 'BankTransfer',
      wiretransfer: 'WireTransfer',
      cash: 'Cash',
      check: 'Check',
      moneyorder: 'MoneyOrder',
      zelle: 'Zelle',
      offlinepartial: 'Offline_Partial',
      'offline(partial)': 'Offline_Partial',
      offline: 'Offline',
    };
    return map[compact] || 'CreditCard';
  }

  private isTenantOnlinePayment(payment: any): boolean {
    const createdByStr = String(payment?.createdBy || '').toLowerCase().trim();
    const methodStr = String(payment?.paymentMethod || '').trim();
    const refStr = String(payment?.referenceNumber || '').toUpperCase().trim();
    return (
      createdByStr === 'tenant' ||
      createdByStr.startsWith('tenant portal') ||
      ['Razorpay', 'Stripe', 'AuthorizeNet'].includes(methodStr) ||
      refStr.startsWith('STRIPE-') ||
      refStr.startsWith('RAZORPAY-') ||
      refStr.startsWith('AUTHNET-')
    );
  }

  private async resolveTenantContext(companyId?: string, propertyId?: string, user?: any) {
    let resolvedCompanyId = companyId;
    let resolvedPropertyId = propertyId;
    let tenantRecord: any = null;

    const role = user?.roleName || user?.role;
    if ((role === 'Tenant' || !resolvedPropertyId) && user?.email) {
      try {
        tenantRecord = await prisma.tenant.findFirst({
          where: {
            email: user.email,
            ...(resolvedCompanyId ? { companyId: resolvedCompanyId } : {}),
          },
          include: { unit: true },
        });
        if (!resolvedCompanyId && tenantRecord?.companyId) {
          resolvedCompanyId = tenantRecord.companyId;
        }
        if (!resolvedPropertyId) {
          if (tenantRecord?.propertyId) {
            resolvedPropertyId = tenantRecord.propertyId;
          } else if (tenantRecord?.unit?.propertyId) {
            resolvedPropertyId = tenantRecord.unit.propertyId;
          }
        }
      } catch (err) {
        console.error('Failed to resolve tenant context for gateway:', err);
      }
    }

    let propertyRecord: any = null;
    if (resolvedPropertyId) {
      propertyRecord = await prisma.property.findFirst({
        where: {
          id: resolvedPropertyId,
          ...(resolvedCompanyId ? { companyId: resolvedCompanyId } : {}),
        },
      });
    }

    return {
      companyId: resolvedCompanyId,
      propertyId: propertyRecord?.id || resolvedPropertyId,
      property: propertyRecord,
      tenant: tenantRecord,
    };
  }

  private async resolveProviderCredentials(
    provider: SupportedPaymentProvider,
    companyId?: string,
    propertyId?: string,
    user?: any
  ): Promise<{
    provider: SupportedPaymentProvider;
    publicKey: string;
    secretKey: string;
    source: 'PROPERTY' | 'COMPANY';
    companyId?: string;
    propertyId?: string;
    propertyName?: string;
  }> {
    const ctx = await this.resolveTenantContext(companyId, propertyId, user);
    const prop = ctx.property;

    // 1. Property-level custom gateway (if configured & not COMPANY_DEFAULT)
    if (prop && prop.paymentProvider && prop.paymentProvider !== 'COMPANY_DEFAULT') {
      if (
        prop.paymentProvider === provider &&
        prop.paymentStatus === 'Active' &&
        prop.paymentAccountId &&
        prop.encryptedPaymentToken &&
        prop.paymentTokenIv
      ) {
        try {
          const secretKey = decrypt(prop.encryptedPaymentToken, prop.paymentTokenIv);
          if (secretKey) {
            return {
              provider,
              publicKey: prop.paymentAccountId,
              secretKey,
              source: 'PROPERTY',
              companyId: prop.companyId || ctx.companyId,
              propertyId: prop.id,
              propertyName: prop.name,
            };
          }
        } catch (err) {
          console.error(`Failed to decrypt Property ${provider} secret:`, err);
        }
      }
      throw new AppError(
        `${provider.replace('_', '.')} is not active or configured for this property.`,
        400,
        'GATEWAY_NOT_CONFIGURED'
      );
    }

    // 2. Company-level integration (strictly scoped to companyId, ZERO .env fallback)
    if (ctx.companyId) {
      const integration = await prisma.companyIntegration.findFirst({
        where: { companyId: ctx.companyId, provider, status: 'Active' },
      });
      if (integration && integration.accountSid && integration.encryptedAuthToken && integration.encryptionIv) {
        try {
          const secretKey = decrypt(integration.encryptedAuthToken, integration.encryptionIv);
          if (secretKey) {
            return {
              provider,
              publicKey: integration.accountSid,
              secretKey,
              source: 'COMPANY',
              companyId: ctx.companyId,
              propertyId: ctx.propertyId,
              propertyName: prop?.name,
            };
          }
        } catch (err) {
          console.error(`Failed to decrypt Company ${provider} secret:`, err);
        }
      }
    }

    throw new AppError(
      `${provider.replace('_', '.')} gateway is not configured or active for your property manager.`,
      400,
      'GATEWAY_NOT_CONFIGURED'
    );
  }

  /**
   * Get active payment gateway configuration(s) for a specific property or company (NO .env/mock fallback)
   */
  async getActiveGateway(companyId?: string, propertyId?: string, user?: any) {
    const ctx = await this.resolveTenantContext(companyId, propertyId, user);
    const property = ctx.property;

    // 1. Property-specific Gateway override
    if (property && property.paymentProvider && property.paymentProvider !== 'COMPANY_DEFAULT') {
      if (
        property.paymentStatus === 'Active' &&
        property.paymentAccountId &&
        property.encryptedPaymentToken &&
        property.paymentTokenIv &&
        ['RAZORPAY', 'STRIPE', 'AUTHORIZE_NET'].includes(property.paymentProvider)
      ) {
        const provider = property.paymentProvider as SupportedPaymentProvider;
        const entry = {
          provider,
          source: 'PROPERTY' as const,
          propertyId: property.id,
          propertyName: property.name,
          ...(provider === 'RAZORPAY' ? { keyId: property.paymentAccountId } : {}),
          ...(provider === 'STRIPE' ? { publishableKey: property.paymentAccountId } : {}),
          ...(provider === 'AUTHORIZE_NET' ? { apiLoginId: property.paymentAccountId } : {}),
        };
        return {
          ...entry,
          availableGateways: [entry],
        };
      }
      return { provider: 'NONE', availableGateways: [], source: 'NONE' };
    }

    // 2. Company-level Active Payment Integrations (supports 1, 2, or all 3 active gateways)
    if (ctx.companyId) {
      const integrations = await prisma.companyIntegration.findMany({
        where: {
          companyId: ctx.companyId,
          status: 'Active',
          provider: { in: ['AUTHORIZE_NET', 'STRIPE', 'RAZORPAY'] },
        },
      });

      const availableGateways = integrations
        .filter((i: any) => i.accountSid && i.encryptedAuthToken && i.encryptionIv)
        .map((i: any) => {
          const provider = i.provider as SupportedPaymentProvider;
          return {
            provider,
            source: 'COMPANY' as const,
            propertyId: property?.id,
            propertyName: property?.name,
            ...(provider === 'RAZORPAY' ? { keyId: i.accountSid } : {}),
            ...(provider === 'STRIPE' ? { publishableKey: i.accountSid } : {}),
            ...(provider === 'AUTHORIZE_NET' ? { apiLoginId: i.accountSid } : {}),
          };
        });

      if (availableGateways.length > 0) {
        return {
          ...availableGateways[0],
          availableGateways,
        };
      }
    }

    return { provider: 'NONE', availableGateways: [], source: 'NONE' };
  }

  /**
   * Ensures Tenant Portal online checkouts never exceed the tenant's unpaid invoice balance.
   */
  private async assertTenantPaymentWithinBalance(user: any, amount: number, companyId?: string) {
    const role = String(user?.roleName || user?.role || '').trim();
    if (role !== 'Tenant' || !user?.email) return;

    const targetCompanyId = companyId || user?.companyId;
    const tenant = await prisma.tenant.findFirst({
      where: {
        email: String(user.email).trim(),
        ...(targetCompanyId ? { companyId: targetCompanyId } : {}),
      },
      select: { id: true, companyId: true },
    });
    if (!tenant) {
      throw new AppError('Tenant account not found for payment.', 404, 'TENANT_NOT_FOUND');
    }

    const softDeleted = await getSoftDeletedSets(targetCompanyId || tenant.companyId || undefined);
    const unpaidInvoices = await prisma.invoice.findMany({
      where: {
        tenantId: tenant.id,
        ...(targetCompanyId ? { companyId: targetCompanyId } : {}),
        status: { notIn: ['Paid', 'Fully Paid', 'FullyPaid', 'Void', 'Cancelled'] },
      },
      select: { id: true, amount: true, paidAmount: true, balance: true, propertyId: true, unitNumber: true },
    });

    const totalRemaining = unpaidInvoices.reduce((sum, inv) => {
      if (softDeleted.invoices.has(inv.id)) return sum;
      if (inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId))) return sum;
      if (isDeletedUnitRecord(softDeleted, inv.propertyId, inv.unitNumber)) return sum;
      const amt = Number(inv.amount || 0);
      const paid = Number(inv.paidAmount || 0);
      const bal = inv.balance !== null && inv.balance !== undefined ? Math.max(0, Number(inv.balance)) : Math.max(0, amt - paid);
      return sum + bal;
    }, 0);

    const roundedRemaining = Math.round(totalRemaining * 100) / 100;
    if (roundedRemaining <= 0.005) {
      throw new AppError('No unpaid invoice balance remaining.', 400, 'NO_OUTSTANDING_BALANCE');
    }
    if (Number(amount) > roundedRemaining + 0.01) {
      throw new AppError(
        `Payment amount ($${Number(amount).toLocaleString()}) cannot exceed your outstanding balance ($${roundedRemaining.toLocaleString()}).`,
        400,
        'AMOUNT_EXCEEDS_BALANCE'
      );
    }
  }

  /**
   * Create Razorpay Order via live Razorpay API using strictly Property or Company credentials (NO .env fallback)
   */
  async createRazorpayOrder(amount: number, currency: string = 'USD', companyId?: string, propertyId?: string, user?: any) {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppError('Valid payment amount is required.', 400, 'VALIDATION_ERROR');
    }
    await this.assertTenantPaymentWithinBalance(user, Number(amount), companyId);

    const creds = await this.resolveProviderCredentials('RAZORPAY', companyId, propertyId, user);
    const amountInPaise = Math.round(amount * 100);
    const authHeader = Buffer.from(`${creds.publicKey}:${creds.secretKey}`).toString('base64');

    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Basic ${authHeader}`,
      },
      body: JSON.stringify({
        amount: amountInPaise,
        currency: currency === 'INR' ? 'INR' : 'USD',
        receipt: `rcpt_${Date.now()}`,
      }),
    });

    if (!res.ok) {
      const errorBody: any = await res.json().catch(() => ({}));
      throw new AppError(errorBody.error?.description || 'Failed to create Razorpay Order', 400, 'RAZORPAY_ORDER_FAILED');
    }

    const order: any = await res.json();
    return {
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: creds.publicKey,
    };
  }

  /**
   * Verify Razorpay Payment Signature (mandatory) and save DB payment only on valid verification
   */
  async verifyRazorpayPayment(data: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
    amount: number;
    companyId?: string;
    propertyId?: string;
    userEmail?: string;
    userRole?: string;
  }) {
    const cleanOrderId = (data.razorpayOrderId || '').trim();
    const cleanPaymentId = (data.razorpayPaymentId || '').trim();
    const cleanSignature = (data.razorpaySignature || '').trim();

    if (!cleanOrderId || !cleanPaymentId || !cleanSignature) {
      throw new AppError('Missing Razorpay payment verification parameters.', 400, 'SIGNATURE_INVALID');
    }

    const creds = await this.resolveProviderCredentials('RAZORPAY', data.companyId, data.propertyId, {
      email: data.userEmail,
      roleName: data.userRole,
    });

    const expectedSignature = crypto
      .createHmac('sha256', creds.secretKey)
      .update(`${cleanOrderId}|${cleanPaymentId}`)
      .digest('hex');

    if (expectedSignature !== cleanSignature) {
      throw new AppError('Invalid Razorpay signature. Transaction failed.', 400, 'SIGNATURE_INVALID');
    }

    // Fetch authoritative payment amount & status from Razorpay API (do not trust client-submitted amount)
    const authHeader = Buffer.from(`${creds.publicKey}:${creds.secretKey}`).toString('base64');
    const rzpRes = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(cleanPaymentId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Basic ${authHeader}`,
        },
      }
    );

    const rzpPayment: any = await rzpRes.json().catch(() => ({}));
    if (!rzpRes.ok || !rzpPayment?.id) {
      throw new AppError(
        rzpPayment?.error?.description || 'Failed to verify Razorpay payment details.',
        400,
        'RAZORPAY_VERIFY_FAILED'
      );
    }

    if (rzpPayment.order_id && rzpPayment.order_id !== cleanOrderId) {
      throw new AppError('Razorpay payment does not match order ID.', 400, 'ORDER_MISMATCH');
    }

    if (rzpPayment.status !== 'captured' && rzpPayment.status !== 'authorized') {
      throw new AppError('Razorpay payment has not been completed.', 400, 'PAYMENT_NOT_PAID');
    }

    const verifiedAmount = Math.round(((Number(rzpPayment.amount) || 0) / 100) * 100) / 100;
    if (!Number.isFinite(verifiedAmount) || verifiedAmount <= 0) {
      throw new AppError('Invalid verified Razorpay payment amount.', 400, 'PAYMENT_AMOUNT_INVALID');
    }

    return this.processPayment({
      amount: verifiedAmount,
      paymentMethod: 'CreditCard',
      referenceNumber: `RAZORPAY-${cleanPaymentId}`,
      createdBy: 'Tenant Portal (Razorpay)',
      gatewayVerified: true,
      companyId: creds.companyId || data.companyId,
      propertyId: creds.propertyId || data.propertyId,
      userEmail: data.userEmail,
      userRole: data.userRole,
    });
  }

  /**
   * Create Stripe Checkout Session using strictly Property or Company credentials (NO .env fallback)
   */
  async createStripeCheckoutSession(data: {
    amount: number;
    companyId?: string;
    propertyId?: string;
    user?: any;
    successUrl: string;
    cancelUrl: string;
  }) {
    if (!Number.isFinite(data.amount) || data.amount <= 0) {
      throw new AppError('Valid payment amount is required.', 400, 'VALIDATION_ERROR');
    }
    await this.assertTenantPaymentWithinBalance(data.user, Number(data.amount), data.companyId);

    const creds = await this.resolveProviderCredentials('STRIPE', data.companyId, data.propertyId, data.user);
    const unitAmount = Math.round(Number(data.amount) * 100);
    const label = creds.propertyName ? `Rent Payment - ${creds.propertyName}` : 'Rent Payment';

    const params = new URLSearchParams();
    params.append('mode', 'payment');
    params.append('payment_method_types[0]', 'card');
    params.append('line_items[0][price_data][currency]', 'usd');
    params.append('line_items[0][price_data][unit_amount]', String(unitAmount));
    params.append('line_items[0][price_data][product_data][name]', label);
    params.append('line_items[0][quantity]', '1');
    params.append('success_url', data.successUrl);
    params.append('cancel_url', data.cancelUrl);
    if (data.user?.email) {
      params.append('customer_email', data.user.email);
    }

    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${creds.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const session: any = await res.json().catch(() => ({}));
    if (!res.ok || !session?.id || !session?.url) {
      throw new AppError(session?.error?.message || 'Failed to initiate Stripe checkout session.', 400, 'STRIPE_SESSION_FAILED');
    }

    return {
      sessionId: session.id,
      url: session.url,
      publishableKey: creds.publicKey,
    };
  }

  /**
   * Verify Stripe Checkout Session with Stripe API before recording RentPayment
   */
  async verifyStripeSession(data: {
    sessionId: string;
    companyId?: string;
    propertyId?: string;
    userEmail?: string;
    userRole?: string;
  }) {
    const cleanId = (data.sessionId || '').trim();
    if (!cleanId) {
      throw new AppError('Stripe checkout session ID is required.', 400, 'VALIDATION_ERROR');
    }

    const creds = await this.resolveProviderCredentials('STRIPE', data.companyId, data.propertyId, {
      email: data.userEmail,
      roleName: data.userRole,
    });

    const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(cleanId)}`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${creds.secretKey}`,
      },
    });

    const session: any = await res.json().catch(() => ({}));
    if (!res.ok || !session?.id) {
      throw new AppError(session?.error?.message || 'Failed to verify Stripe session.', 400, 'STRIPE_VERIFY_FAILED');
    }

    if (session.payment_status !== 'paid') {
      throw new AppError('Stripe payment has not been completed or paid.', 400, 'PAYMENT_NOT_PAID');
    }

    const verifiedAmount = Math.round(((Number(session.amount_total) || 0) / 100) * 100) / 100;
    const stripeTxId = typeof session.payment_intent === 'string' && session.payment_intent
      ? session.payment_intent
      : session.id;

    return this.processPayment({
      amount: verifiedAmount,
      paymentMethod: 'CreditCard',
      referenceNumber: `STRIPE-${stripeTxId}`,
      createdBy: 'Tenant Portal (Stripe)',
      gatewayVerified: true,
      companyId: creds.companyId || data.companyId,
      propertyId: creds.propertyId || data.propertyId,
      userEmail: data.userEmail,
      userRole: data.userRole,
    });
  }

  /**
   * Generate Authorize.Net Accept Hosted Token using Property or Company credentials (NO .env fallback)
   */
  async createAuthorizeNetHostedToken(data: {
    amount: number;
    companyId?: string;
    propertyId?: string;
    user?: any;
    platform?: string;
    requestOrigin?: string;
    backendOrigin?: string;
    apiPrefix?: string;
  }) {
    if (!Number.isFinite(data.amount) || data.amount <= 0) {
      throw new AppError('Valid payment amount is required.', 400, 'VALIDATION_ERROR');
    }
    await this.assertTenantPaymentWithinBalance(data.user, Number(data.amount), data.companyId);

    const creds = await this.resolveProviderCredentials('AUTHORIZE_NET', data.companyId, data.propertyId, data.user);
    const isMobile = data.platform === 'mobile';
    const apiPrefix = data.apiPrefix || '/api/v1';
    const useBackendCommunicator = isMobile || (!process.env.FRONTEND_URL && !data.requestOrigin);

    const hosted = await authorizeNetService.getHostedPaymentToken({
      amount: Number(data.amount),
      planName: creds.propertyName || 'Rent Payment',
      description: creds.propertyName ? `Rent Payment - ${creds.propertyName}` : 'Monthly Rent Payment',
      buttonText: 'Pay Rent Now',
      returnBaseUrl: process.env.FRONTEND_URL || data.requestOrigin,
      credentials: {
        apiLoginId: creds.publicKey,
        transactionKey: creds.secretKey,
      },
      ...(useBackendCommunicator && data.backendOrigin
        ? {
            communicatorUrl: `${data.backendOrigin}${apiPrefix}/auth/iframe-communicator`,
            returnUrl: `${data.backendOrigin}${apiPrefix}/auth/hosted-return?action=return`,
            cancelUrl: `${data.backendOrigin}${apiPrefix}/auth/hosted-return?action=cancel`,
          }
        : {}),
    });

    return {
      token: hosted.token,
      hostedUrl: hosted.hostedUrl,
      environment: hosted.environment,
      apiLoginId: creds.publicKey,
    };
  }

  /**
   * Verify Authorize.Net transaction with merchant's own credentials before recording RentPayment
   */
  async verifyAuthorizeNetPayment(data: {
    transactionId: string;
    amount: number;
    companyId?: string;
    propertyId?: string;
    userEmail?: string;
    userRole?: string;
  }) {
    const cleanTxId = (data.transactionId || '').trim();
    if (!cleanTxId) {
      throw new AppError('Authorize.Net transaction ID is required.', 400, 'VALIDATION_ERROR');
    }

    const creds = await this.resolveProviderCredentials('AUTHORIZE_NET', data.companyId, data.propertyId, {
      email: data.userEmail,
      roleName: data.userRole,
    });

    const verifyResult = await authorizeNetService.verifyTransaction(
      cleanTxId,
      data.amount > 0 ? data.amount : undefined,
      {
        apiLoginId: creds.publicKey,
        transactionKey: creds.secretKey,
      }
    );

    if (!verifyResult.success) {
      throw new AppError(`Payment verification failed: ${verifyResult.message}`, 400, 'PAYMENT_FAILED');
    }

    return this.processPayment({
      amount: verifyResult.amount || data.amount,
      paymentMethod: 'CreditCard',
      referenceNumber: `AUTHNET-${cleanTxId}`,
      createdBy: 'Tenant Portal (Authorize.Net)',
      gatewayVerified: true,
      companyId: creds.companyId || data.companyId,
      propertyId: creds.propertyId || data.propertyId,
      userEmail: data.userEmail,
      userRole: data.userRole,
    });
  }
  async getAllPayments(companyId?: string, user?: any) {
    let whereClause: any = companyId ? { companyId } : {};
    const userRole = user?.roleName || user?.role;
    if (userRole === 'Tenant' && user?.email) {
      const tenant = await prisma.tenant.findFirst({
        where: { email: user.email, ...(companyId ? { companyId } : {}) },
      });
      if (tenant) {
        whereClause = { tenantId: tenant.id, ...(companyId ? { companyId } : {}) };
      } else {
        return [];
      }
    } else if (companyId) {
      whereClause = {
        companyId,
        tenant: {
          companyId,
          status: { not: 'Inactive' },
        },
      };
    }

    // Clean up any historical REFUND- entries from rentPayment table so they never pollute rent collections
    await prisma.rentPayment.deleteMany({
      where: {
        referenceNumber: {
          startsWith: 'REFUND-',
        },
      },
    }).catch(() => null);

    const cleanWhereClause = {
      ...whereClause,
      NOT: {
        referenceNumber: {
          startsWith: 'REFUND-',
        },
      },
    };

    const softDeleted = await getSoftDeletedSets(companyId);
    const filterActivePayments = (payments: any[]) =>
      (payments || []).filter((p) => {
        if (p.propertyId && (softDeleted.properties.has(p.propertyId) || softDeleted.inactiveProperties.has(p.propertyId))) return false;
        if (p.unitId && softDeleted.units.has(p.unitId)) return false;
        if (p.tenantId && softDeleted.tenants.has(p.tenantId)) return false;
        const uNum = p.unit?.unitNumber || p.unitNumber;
        if (isDeletedUnitRecord(softDeleted, p.propertyId, uNum)) return false;
        if (p.property?.status === 'Deleted' || p.property?.status === 'Inactive') return false;
        if (String(p.unit?.status || '') === 'Deleted') return false;
        if (p.tenant?.status === 'Inactive') return false;
        return true;
      });

    const attachAllocations = async (list: any[]) => {
      const ids = list.map((p: any) => p.id).filter(Boolean);
      const allocMap = await getAllocationsForPayments(ids);
      return list.map((p: any) => {
        const allocations = allocMap.get(p.id) || [];
        return {
          ...p,
          allocations,
          invoiceId: allocations[0]?.invoiceId || p.invoiceId || null,
        };
      });
    };

    try {
      const payments = await prisma.rentPayment.findMany({
        where: cleanWhereClause,
        include: {
          tenant: true,
          property: true,
          unit: true,
          lease: true,
        },
        orderBy: {
          paidDate: 'desc',
        },
      });
      return attachAllocations(filterActivePayments(payments));
    } catch (err: any) {
      if (err?.message?.includes('Field') || err?.message?.includes('Inconsistent query result')) {
        const rawPayments = await prisma.rentPayment.findMany({
          where: cleanWhereClause,
          orderBy: {
            paidDate: 'desc',
          },
        });

        const tenantIds = rawPayments.map((p) => p.tenantId).filter(Boolean) as string[];
        const propertyIds = rawPayments.map((p) => p.propertyId).filter(Boolean) as string[];
        const unitIds = rawPayments.map((p) => p.unitId).filter(Boolean) as string[];
        const leaseIds = rawPayments.map((p) => p.leaseId).filter(Boolean) as string[];

        const [tenants, properties, units, leases] = await Promise.all([
          tenantIds.length ? prisma.tenant.findMany({ where: { id: { in: tenantIds } } }) : [],
          propertyIds.length ? prisma.property.findMany({ where: { id: { in: propertyIds } } }) : [],
          unitIds.length ? prisma.unit.findMany({ where: { id: { in: unitIds } } }) : [],
          leaseIds.length ? prisma.lease.findMany({ where: { id: { in: leaseIds } } }) : [],
        ]);

        const tenantMap = new Map(tenants.map((t) => [t.id, t]));
        const propMap = new Map(properties.map((p) => [p.id, p]));
        const unitMap = new Map(units.map((u) => [u.id, u]));
        const leaseMap = new Map(leases.map((l) => [l.id, l]));

        const hydrated = rawPayments.map((p) => ({
          ...p,
          tenant: (p.tenantId && tenantMap.get(p.tenantId)) || null,
          property: (p.propertyId && propMap.get(p.propertyId)) || null,
          unit: (p.unitId && unitMap.get(p.unitId)) || null,
          lease: (p.leaseId && leaseMap.get(p.leaseId)) || null,
        }));
        return attachAllocations(filterActivePayments(hydrated));
      }
      throw err;
    }
  }

  async processPayment(data: any) {
    let tenantId = data.tenantId;
    let propertyId = data.propertyId;
    let unitId = data.unitId;
    let leaseId = data.leaseId;

    // 1. Verify tenant exists (strictly isolated to companyId — never fall back to a random tenant)
    let tenant = null;
    if (data.userRole === 'Tenant' && data.userEmail) {
      if (!data.gatewayVerified) {
        throw new AppError(
          'Tenants must complete rent payment through an active verified online payment gateway.',
          403,
          'GATEWAY_VERIFICATION_REQUIRED'
        );
      }
      tenant = await prisma.tenant.findFirst({
        where: {
          email: String(data.userEmail).trim(),
          ...(data.companyId ? { companyId: data.companyId } : {}),
        },
        include: { unit: true },
      });
      if (!tenant) {
        throw new AppError('Tenant account not found for this payment.', 404, 'TENANT_NOT_FOUND');
      }
    }

    if (!tenant && !tenantId) {
      const hintInvoiceId =
        data.invoiceAllocations?.[0]?.invoiceId ||
        data.invoiceIds?.[0] ||
        data.invoiceId;
      if (hintInvoiceId) {
        const hintInv = await prisma.invoice.findFirst({
          where: {
            id: String(hintInvoiceId),
            ...(data.companyId ? { companyId: data.companyId } : {}),
          },
          select: { tenantId: true },
        });
        if (hintInv?.tenantId) tenantId = hintInv.tenantId;
      }
    }

    if (tenant) {
      tenantId = tenant.id;
    } else if (tenantId) {
      tenant = await prisma.tenant.findFirst({
        where: {
          id: tenantId,
          ...(data.companyId ? { companyId: data.companyId } : {}),
        },
        include: { unit: true },
      });
    }

    if (!tenant) {
      throw new AppError('Cannot process payment: Valid Tenant is required.', 400, 'TENANT_REQUIRED');
    }

    tenantId = tenant.id;
    if (!unitId && tenant.unitId) {
      unitId = tenant.unitId;
    }

    // 2. Look for existing lease for this tenant
    if (tenantId) {
      const lease = await prisma.lease.findFirst({
        where: { tenantId },
        orderBy: { startDate: 'desc' },
      });
      if (lease) {
        leaseId = lease.id;
        propertyId = lease.propertyId;
        unitId = lease.unitId;
      }
    }

    if (!leaseId && unitId && tenantId) {
      const unitLease = await prisma.lease.findFirst({
        where: { unitId, tenantId },
        orderBy: { startDate: 'desc' },
      });
      if (unitLease) {
        leaseId = unitLease.id;
        propertyId = unitLease.propertyId;
      }
    }

    // 3. Ensure unitId points to a REAL Unit record (no random company-wide fallback)
    const unit = unitId ? await prisma.unit.findUnique({ where: { id: unitId } }) : null;
    if (unit) {
      unitId = unit.id;
      if (!propertyId) propertyId = unit.propertyId;
    } else {
      unitId = undefined;
    }

    // 4. Ensure propertyId points to a REAL Property record (no random company-wide fallback)
    let property = propertyId ? await prisma.property.findUnique({ where: { id: propertyId } }) : null;
    if (!property && unit?.propertyId) {
      property = await prisma.property.findUnique({ where: { id: unit.propertyId } });
    }
    if (property) {
      propertyId = property.id;
    } else {
      propertyId = undefined;
    }

    // 5. If still no lease, create a valid lease with guaranteed existing foreign keys
    if (!leaseId && tenantId && propertyId && unitId) {
      const existingLease = await prisma.lease.findFirst({
        where: { tenantId, propertyId, unitId }
      });
      if (existingLease) {
        leaseId = existingLease.id;
      } else {
        const dummyLease = await prisma.lease.create({
          data: {
            tenantId,
            propertyId,
            unitId,
            startDate: new Date(),
            endDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
            rentAmount: Number(data.amount) || 1000,
            depositAmount: 1000,
            status: 'Active',
            companyId: data.companyId || tenant?.companyId || property?.companyId,
          },
        });
        leaseId = dummyLease.id;
      }
    }

    if (!leaseId || !propertyId || !unitId || !tenantId) {
      throw new Error('Cannot process payment: Valid Tenant, Property, Unit, and Lease are required.');
    }

    const requestedAllocations: InvoiceAllocationInput[] = Array.isArray(data.invoiceAllocations) && data.invoiceAllocations.length > 0
      ? data.invoiceAllocations
          .filter((a: any) => a?.invoiceId)
          .map((a: any) => ({
            invoiceId: String(a.invoiceId),
            ...(a.amount !== undefined ? { amount: Number(a.amount) } : {}),
          }))
      : Array.isArray(data.invoiceIds) && data.invoiceIds.length > 0
      ? data.invoiceIds.filter(Boolean).map((id: any) => ({ invoiceId: String(id) }))
      : data.invoiceId
      ? [{ invoiceId: String(data.invoiceId) }]
      : [];

    if (data.requireInvoice && requestedAllocations.length === 0) {
      throw new AppError(
        'Please select at least one unpaid invoice before recording this payment.',
        400,
        'INVOICE_REQUIRED'
      );
    }

    await ensurePaymentAllocationsTable();
    const refNum = data.referenceNumber || `REF-${Date.now()}`;

    return prisma.$transaction(async (tx: any) => {
      const existingPayment = await tx.rentPayment.findFirst({
        where: { referenceNumber: refNum },
      });
      if (existingPayment) {
        throw new AppError(`A payment with reference number "${refNum}" has already been processed.`, 400, 'DUPLICATE_PAYMENT');
      }

      if (requestedAllocations.length > 0) {
        const requestedIds = Array.from(new Set(requestedAllocations.map((a) => a.invoiceId)));
        const selectedInvoices = await tx.invoice.findMany({
          where: {
            id: { in: requestedIds },
            tenantId,
            ...(data.companyId ? { companyId: data.companyId } : {}),
            status: { notIn: ['Void', 'Cancelled'] },
          },
        });
        if (selectedInvoices.length !== requestedIds.length) {
          throw new AppError(
            'One or more selected invoices do not belong to this tenant or cannot receive payment.',
            400,
            'INVALID_INVOICE_SELECTION'
          );
        }

        const totalAvailableBalance = selectedInvoices.reduce((sum: number, inv: any) => {
          const invAmt = Number(inv.amount || 0);
          const invPaid = Number(inv.paidAmount || 0);
          const bal =
            inv.balance !== undefined && inv.balance !== null
              ? Math.max(0, Number(inv.balance))
              : Math.max(0, invAmt - invPaid);
          return sum + bal;
        }, 0);

        if (totalAvailableBalance <= 0.005) {
          throw new AppError(
            'Selected invoice(s) are already fully paid.',
            400,
            'INVOICE_ALREADY_PAID'
          );
        }

        if (Number(data.amount) > totalAvailableBalance + 0.01) {
          throw new AppError(
            `Payment amount ($${Number(data.amount).toLocaleString()}) exceeds selected invoice balance ($${(Math.round(totalAvailableBalance * 100) / 100).toLocaleString()}).`,
            400,
            'AMOUNT_EXCEEDS_INVOICES'
          );
        }
      }

      const createdByValue = data.createdBy || (data.userRole === 'Tenant' ? 'Tenant Portal' : 'Manager');

      const normalizedMethod = this.normalizePaymentMethod(data.paymentMethod);

      let normalizedStatus: 'Paid' | 'PartiallyPaid' = 'Paid';
      if (data.status === 'Partially Paid' || data.status === 'PartiallyPaid' || normalizedMethod === 'Offline_Partial') {
        normalizedStatus = 'PartiallyPaid';
      }

      const payment = await tx.rentPayment.create({
        data: {
          tenantId: tenantId,
          propertyId: propertyId,
          unitId: unitId,
          leaseId: leaseId,
          amount: Number(data.amount),
          dueDate: new Date(data.dueDate || Date.now()),
          paidDate: new Date(data.paidDate || Date.now()),
          status: normalizedStatus,
          paymentMethod: normalizedMethod as any,
          referenceNumber: refNum,
          createdBy: createdByValue,
          companyId: data.companyId || tenant?.companyId || property?.companyId,
        },
        include: {
          tenant: true,
          property: true,
          unit: true,
          company: true,
        }
      });

      // Create real notifications for Property Manager, Tenant, Collection Manager, and Owner
      const tenantNameStr = tenant ? `${tenant.firstName} ${tenant.lastName}` : 'Resident';
      const unitNumStr = unit ? unit.unitNumber : '';

      // 1. Property Manager
      await tx.notification.create({
        data: {
          title: 'Payment Received',
          message: `Payment of $${payment.amount.toLocaleString()} received from ${tenantNameStr}`,
          type: 'success',
          role: 'Property Manager',
          companyId: payment.companyId,
          targetId: payment.id,
          targetUrl: '/payments',
        },
      });

      // 2. Tenant (strictly addressed to this tenant)
      if (tenant) {
        await tx.notification.create({
          data: {
            title: 'Payment Receipt Confirmed',
            message: `Your payment of $${payment.amount.toLocaleString()} ${unitNumStr ? `for Unit ${unitNumStr}` : ''} has been processed.`,
            type: 'success',
            role: 'Tenant',
            companyId: payment.companyId,
            targetId: tenant.id,
            userId: (tenant as any)?.userId || (tenant as any)?.user?.id || null,
            targetUrl: '/tenant/payments',
          },
        });
      }

      // 3. Collection Manager
      await tx.notification.create({
        data: {
          title: 'Rent Collected',
          message: `Payment of $${payment.amount.toLocaleString()} cleared for ${tenantNameStr} (Unit ${unitNumStr || 'N/A'})`,
          type: 'success',
          role: 'Collection Manager',
          companyId: payment.companyId,
          targetId: payment.id,
          targetUrl: '/payments',
        },
      });

      // 4. Owner (strictly for property owner)
      if (property?.ownerId) {
        await tx.notification.create({
          data: {
            title: 'Rental Income Collected',
            message: `Rent of $${payment.amount.toLocaleString()} collected for ${property.name || 'your property'}`,
            type: 'success',
            role: 'Owner',
            companyId: payment.companyId,
            targetId: property.ownerId,
            targetUrl: '/owner/financials',
          },
        });
      }

      // Dispatch live Meta WhatsApp message if tenant phone is registered
      if (tenant?.phone && payment.companyId) {
        whatsappService.sendWhatsAppMessage({
          companyId: payment.companyId,
          to: tenant.phone,
          message: `Hello ${tenant.firstName}, your payment of $${payment.amount.toLocaleString()} has been received and processed. Reference ID: ${payment.referenceNumber}. Thank you!`,
        }).catch((err: any) => console.error('WhatsApp dispatch warning:', err));
      }



      if (requestedAllocations.length > 0) {
        const resolvedAllocations = await buildResolvedAllocations(
          tx,
          tenantId,
          payment.companyId || data.companyId || null,
          Number(data.amount),
          requestedAllocations
        );
        if (resolvedAllocations.length > 0) {
          await applyAllocationsToSelectedInvoicesOnly(
            tx,
            payment.id,
            tenantId,
            payment.companyId || data.companyId || null,
            resolvedAllocations,
            normalizedStatus
          );
        }
      } else {
        await applyUnlinkedSinglePaymentToInvoices(
          tx,
          tenantId,
          payment.id,
          payment.companyId || data.companyId || null,
          Number(data.amount),
          data.dueDate || data.paidDate || null,
          normalizedStatus
        );
      }

      // Update Checking Account (Asset)
      const checkingAccount = await tx.coAAccount.findFirst({
        where: data.companyId
          ? { companyId: data.companyId, OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
          : { OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
      });
      if (checkingAccount) {
        await tx.coAAccount.update({
          where: { id: checkingAccount.id },
          data: { balance: { increment: payment.amount } }
        });
      }

      // Update Rental Income Account (Revenue)
      const incomeAccount = await tx.coAAccount.findFirst({
        where: data.companyId
          ? { companyId: data.companyId, OR: [{ accountCode: '4010' }, { type: 'Revenue' }] }
          : { OR: [{ accountCode: '4010' }, { type: 'Revenue' }] }
      });
      if (incomeAccount) {
        await tx.coAAccount.update({
          where: { id: incomeAccount.id },
          data: { balance: { increment: payment.amount } }
        });
      }

      return payment;
    }, {
      maxWait: 10000,
      timeout: 30000,
    });
  }

  async getPaymentById(id: string, companyId?: string) {
    const whereClause: any = { id };
    if (companyId) whereClause.companyId = companyId;

    const payment = await prisma.rentPayment.findFirst({
      where: whereClause,
      include: {
        tenant: true,
        property: true,
        unit: true,
        lease: true,
      },
    });

    if (!payment) {
      throw new AppError('Payment record not found.', 404, 'NOT_FOUND');
    }

    const allocMap = await getAllocationsForPayments([payment.id]);
    const allocations = allocMap.get(payment.id) || [];
    return {
      ...payment,
      allocations,
      invoiceId: allocations[0]?.invoiceId || null,
    };
  }

  async updatePayment(id: string, data: any, companyId?: string) {
    const whereClause: any = { id };
    if (companyId) whereClause.companyId = companyId;

    const existingPayment = await prisma.rentPayment.findFirst({
      where: whereClause,
    });

    if (!existingPayment) {
      throw new AppError('Payment record not found.', 404, 'NOT_FOUND');
    }

    // Tenant online payments cannot be edited (locked by business rule)
    if (this.isTenantOnlinePayment(existingPayment)) {
      throw new AppError('Online payments made from Tenant Portal cannot be modified.', 403, 'PAYMENT_LOCKED');
    }

    const updateData: any = {};
    if (data.amount !== undefined) updateData.amount = Number(data.amount);
    if (data.paidDate !== undefined) updateData.paidDate = new Date(data.paidDate);
    if (data.dueDate !== undefined) updateData.dueDate = new Date(data.dueDate);
    if (data.paymentMethod !== undefined) {
      updateData.paymentMethod = this.normalizePaymentMethod(data.paymentMethod);
    }
    if (data.referenceNumber !== undefined) updateData.referenceNumber = data.referenceNumber;
    if (data.status !== undefined) {
      updateData.status = data.status;
    } else if (updateData.paymentMethod !== undefined && updateData.paymentMethod !== existingPayment.paymentMethod) {
      if (updateData.paymentMethod === 'Offline_Partial') {
        updateData.status = 'PartiallyPaid';
      } else if (existingPayment.paymentMethod === 'Offline_Partial') {
        updateData.status = 'Paid';
      }
    }

    await ensurePaymentAllocationsTable();

    return prisma.$transaction(async (tx: any) => {
      if (data.amount !== undefined && Number(data.amount) !== existingPayment.amount) {
        const diff = Number(data.amount) - existingPayment.amount;

        const checkingAccount = await tx.coAAccount.findFirst({
          where: companyId
            ? { companyId, OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
            : { OR: [{ accountCode: '1010' }, { type: 'Asset' }] },
        });
        if (checkingAccount) {
          await tx.coAAccount.update({
            where: { id: checkingAccount.id },
            data: { balance: { increment: diff } },
          });
        }

        const incomeAccount = await tx.coAAccount.findFirst({
          where: companyId
            ? { companyId, OR: [{ accountCode: '4010' }, { type: 'Revenue' }] }
            : { OR: [{ accountCode: '4010' }, { type: 'Revenue' }] },
        });
        if (incomeAccount) {
          await tx.coAAccount.update({
            where: { id: incomeAccount.id },
            data: { balance: { increment: diff } },
          });
        }
      }

      const updatedPayment = await tx.rentPayment.update({
        where: { id },
        data: updateData,
        include: {
          tenant: true,
          property: true,
          unit: true,
          lease: true,
        },
      });

      if (existingPayment.tenantId) {
        const explicitAllocs: InvoiceAllocationInput[] | undefined =
          Array.isArray(data.invoiceAllocations) && data.invoiceAllocations.length > 0
            ? data.invoiceAllocations
            : Array.isArray(data.invoiceIds) && data.invoiceIds.length > 0
            ? data.invoiceIds.map((invId: any) => ({ invoiceId: String(invId) }))
            : data.invoiceId
            ? [{ invoiceId: String(data.invoiceId) }]
            : undefined;

        const reverted = await revertExplicitAllocationsForPayment(tx, id);
        const targetInputs: InvoiceAllocationInput[] =
          explicitAllocs && explicitAllocs.length > 0
            ? explicitAllocs
            : reverted.map((r) => ({ invoiceId: r.invoiceId }));

        if (targetInputs.length > 0) {
          const resolved = await buildResolvedAllocations(
            tx,
            existingPayment.tenantId,
            companyId || existingPayment.companyId || null,
            Number(updatedPayment.amount),
            targetInputs
          );
          await applyAllocationsToSelectedInvoicesOnly(
            tx,
            id,
            existingPayment.tenantId,
            companyId || existingPayment.companyId || null,
            resolved,
            String(updatedPayment.status || 'Paid')
          );
        } else if (data.amount !== undefined && Number(data.amount) !== existingPayment.amount) {
          // Legacy unallocated payment edit: adjust only the single matched invoice by delta
          const diff = Number(data.amount) - existingPayment.amount;
          const payMonth = existingPayment.dueDate
            ? new Date(existingPayment.dueDate).toISOString().slice(0, 7)
            : existingPayment.paidDate
            ? new Date(existingPayment.paidDate).toISOString().slice(0, 7)
            : '';
          const tenantInvoices = await tx.invoice.findMany({
            where: { tenantId: existingPayment.tenantId },
            orderBy: { createdAt: 'desc' },
          });
          const linkedInvoice =
            (payMonth && tenantInvoices.find((inv: any) => String(inv.dueDate || '').slice(0, 7) === payMonth)) ||
            tenantInvoices[0];
          if (linkedInvoice) {
            const newPaidAmount = Math.max(0, (linkedInvoice.paidAmount || 0) + diff);
            const newBalance = Math.max(0, linkedInvoice.amount - newPaidAmount);
            const newStatus = newBalance <= 0 ? 'Paid' : newPaidAmount > 0 ? 'Partially Paid' : 'Overdue';
            await tx.invoice.update({
              where: { id: linkedInvoice.id },
              data: {
                paidAmount: newPaidAmount,
                balance: newBalance,
                status: newStatus,
              },
            });
          }
        }
      }

      return updatedPayment;
    }, {
      maxWait: 10000,
      timeout: 30000,
    });
  }

  async deletePayment(id: string, companyId?: string) {
    const whereClause: any = { id };
    if (companyId) whereClause.companyId = companyId;

    const payment = await prisma.rentPayment.findFirst({
      where: whereClause,
    });

    if (!payment) {
      throw new AppError('Payment record not found.', 404, 'NOT_FOUND');
    }

    if (this.isTenantOnlinePayment(payment)) {
      throw new AppError('Online payments made from Tenant Portal cannot be deleted.', 403, 'PAYMENT_LOCKED');
    }

    await ensurePaymentAllocationsTable();

    return prisma.$transaction(async (tx: any) => {
      const checkingAccount = await tx.coAAccount.findFirst({
        where: companyId
          ? { companyId, OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
          : { OR: [{ accountCode: '1010' }, { type: 'Asset' }] },
      });
      if (checkingAccount) {
        const nextAssetBal = Math.max(0, Math.round((Number(checkingAccount.balance || 0) - Number(payment.amount || 0)) * 100) / 100);
        await tx.coAAccount.update({
          where: { id: checkingAccount.id },
          data: { balance: nextAssetBal },
        });
      }

      const incomeAccount = await tx.coAAccount.findFirst({
        where: companyId
          ? { companyId, OR: [{ accountCode: '4010' }, { type: 'Revenue' }] }
          : { OR: [{ accountCode: '4010' }, { type: 'Revenue' }] },
      });
      if (incomeAccount) {
        const nextRevBal = Math.max(0, Math.round((Number(incomeAccount.balance || 0) - Number(payment.amount || 0)) * 100) / 100);
        await tx.coAAccount.update({
          where: { id: incomeAccount.id },
          data: { balance: nextRevBal },
        });
      }

      const revertedExplicit = await revertExplicitAllocationsForPayment(tx, payment.id);

      // Legacy fallback if this payment was created without explicit invoice allocations
      if (revertedExplicit.length === 0 && payment.tenantId) {
        const payMonth = payment.dueDate
          ? getNewYorkDateStr(payment.dueDate).slice(0, 7)
          : payment.paidDate
          ? getNewYorkDateStr(payment.paidDate).slice(0, 7)
          : '';
        const rawTenantInvoices = await tx.invoice.findMany({
          where: { tenantId: payment.tenantId },
          orderBy: { dueDate: 'desc' },
        });
        const tenantInvoices = payMonth
          ? [
              ...rawTenantInvoices.filter((inv: any) => String(inv.dueDate || '').slice(0, 7) === payMonth),
              ...rawTenantInvoices.filter((inv: any) => String(inv.dueDate || '').slice(0, 7) !== payMonth),
            ]
          : rawTenantInvoices;

        let amountToRevert = Math.max(0, Number(payment.amount || 0));
        for (const invoice of tenantInvoices) {
          if (amountToRevert <= 0) break;
          const currentPaid = Math.max(0, Number(invoice.paidAmount || 0));
          const invAmount = Math.max(0, Number(invoice.amount || 0));
          const currentBal = Math.max(0, Number(invoice.balance ?? Math.max(0, invAmount - currentPaid)));
          if (currentPaid > 0) {
            const revertFromInvoice = Math.min(amountToRevert, currentPaid);
            const newPaidAmount = Math.max(0, Math.round((currentPaid - revertFromInvoice) * 100) / 100);
            const newBalance = Math.min(invAmount, Math.max(0, Math.round((currentBal + revertFromInvoice) * 100) / 100));
            const newStatus = newPaidAmount <= 0 ? 'Overdue' : 'Partially Paid';

            await tx.invoice.update({
              where: { id: invoice.id },
              data: {
                paidAmount: newPaidAmount,
                balance: newBalance,
                status: newStatus,
              },
            });
            amountToRevert = Math.max(0, Math.round((amountToRevert - revertFromInvoice) * 100) / 100);
          }
        }
      }

      await tx.rentPayment.delete({
        where: { id: payment.id },
      });

      return { message: 'Payment deleted successfully.' };
    }, {
      maxWait: 10000,
      timeout: 30000,
    });
  }
}

export const paymentService = new PaymentService();
