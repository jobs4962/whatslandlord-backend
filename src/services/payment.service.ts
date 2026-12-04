import prisma from '../config/database';
import { authorizeNetService } from './authorizeNet.service';
import { AppError } from '../utils/appError';
import { decrypt } from '../utils/crypto';
import { whatsappService } from './whatsapp.service';
import * as crypto from 'crypto';
import { getNewYorkDateStr } from './billingAutomation.service';
import { getSoftDeletedSets, isDeletedUnitRecord } from '../utils/restoreBinFilter';


export class PaymentService {
  /**
   * Get active payment gateway configuration for a specific property or company fallback
   */
  async getActiveGateway(companyId?: string, propertyId?: string, user?: any) {
    let resolvedPropertyId = propertyId;

    // If tenant user and propertyId not specified, resolve from tenant's assigned property
    if (!resolvedPropertyId && (user?.roleName === 'Tenant' || user?.role === 'Tenant') && user?.email) {
      try {
        const tenant = await prisma.tenant.findFirst({
          where: { email: user.email },
          include: { unit: true },
        });
        if ((tenant as any)?.propertyId) {
          resolvedPropertyId = (tenant as any).propertyId;
        } else if (tenant?.unit?.propertyId) {
          resolvedPropertyId = tenant.unit.propertyId;
        }
      } catch (err) {
        console.error('Failed to auto-resolve tenant property for gateway:', err);
      }
    }

    // 1. Property-specific Gateway (1st Priority)
    if (resolvedPropertyId) {
      const property: any = await prisma.property.findUnique({
        where: { id: resolvedPropertyId },
      });

      if (
        property &&
        property.paymentProvider &&
        property.paymentProvider !== 'COMPANY_DEFAULT' &&
        property.paymentStatus === 'Active' &&
        property.paymentAccountId
      ) {
        if (property.paymentProvider === 'RAZORPAY') {
          return {
            provider: 'RAZORPAY',
            keyId: property.paymentAccountId,
            source: 'PROPERTY',
            propertyId: property.id,
            propertyName: property.name,
          };
        }
        if (property.paymentProvider === 'STRIPE') {
          return {
            provider: 'STRIPE',
            publishableKey: property.paymentAccountId,
            source: 'PROPERTY',
            propertyId: property.id,
            propertyName: property.name,
          };
        }
        if (property.paymentProvider === 'AUTHORIZE_NET') {
          return {
            provider: 'AUTHORIZE_NET',
            apiLoginId: property.paymentAccountId,
            source: 'PROPERTY',
            propertyId: property.id,
            propertyName: property.name,
          };
        }
      }
    }

    // 2. Company-level Gateway (Option 2 Fallback)
    if (companyId) {
      const integrations = await prisma.companyIntegration.findMany({
        where: { companyId, status: 'Active' },
      });

      const razorpay = integrations.find((i: any) => i.provider === 'RAZORPAY');
      if (razorpay && razorpay.accountSid) {
        return {
          provider: 'RAZORPAY',
          keyId: razorpay.accountSid,
          source: 'COMPANY',
        };
      }

      const stripe = integrations.find((i: any) => i.provider === 'STRIPE');
      if (stripe && stripe.accountSid) {
        return {
          provider: 'STRIPE',
          publishableKey: stripe.accountSid,
          source: 'COMPANY',
        };
      }

      const authorizeNet = integrations.find((i: any) => i.provider === 'AUTHORIZE_NET');
      if (authorizeNet && authorizeNet.accountSid) {
        return {
          provider: 'AUTHORIZE_NET',
          apiLoginId: authorizeNet.accountSid,
          source: 'COMPANY',
        };
      }
    }

    return { provider: 'MANUAL', options: ['ACH', 'Credit Card', 'Debit Card'], source: 'DEFAULT' };
  }

  /**
   * Create Razorpay Order via live Razorpay API (with property credentials or company fallback)
   */
  async createRazorpayOrder(amount: number, currency: string = 'USD', companyId?: string, propertyId?: string) {
    let keyId = process.env.RAZORPAY_KEY_ID || '';
    let keySecret = process.env.RAZORPAY_KEY_SECRET || '';

    // Check Property first
    if (propertyId) {
      const prop: any = await prisma.property.findUnique({ where: { id: propertyId } });
      if (
        prop &&
        prop.paymentProvider === 'RAZORPAY' &&
        prop.paymentStatus === 'Active' &&
        prop.paymentAccountId &&
        prop.encryptedPaymentToken &&
        prop.paymentTokenIv
      ) {
        keyId = prop.paymentAccountId;
        try {
          keySecret = decrypt(prop.encryptedPaymentToken, prop.paymentTokenIv);
        } catch (e) {
          console.error('Failed to decrypt Property Razorpay Secret', e);
        }
      }
    }

    // Fallback to Company Integration
    if ((!keyId || !keySecret) && companyId) {
      const integration = await prisma.companyIntegration.findFirst({
        where: { companyId, provider: 'RAZORPAY', status: 'Active' },
      });
      if (integration && integration.accountSid && integration.encryptedAuthToken && integration.encryptionIv) {
        keyId = integration.accountSid;
        try {
          keySecret = decrypt(integration.encryptedAuthToken, integration.encryptionIv);
        } catch (e) {
          console.error('Failed to decrypt Razorpay Key Secret', e);
        }
      }
    }

    if (!keyId || !keySecret) {
      throw new AppError('Razorpay credentials not configured for this property or company.', 400, 'GATEWAY_ERROR');
    }

    const amountInPaise = Math.round(amount * 100);
    const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');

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
      keyId,
    };
  }

  /**
   * Verify Razorpay Payment Signature and process DB payment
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
    let keySecret = process.env.RAZORPAY_KEY_SECRET || '';

    // Check Property first
    if (data.propertyId) {
      const prop: any = await prisma.property.findUnique({ where: { id: data.propertyId } });
      if (
        prop &&
        prop.paymentProvider === 'RAZORPAY' &&
        prop.paymentStatus === 'Active' &&
        prop.encryptedPaymentToken &&
        prop.paymentTokenIv
      ) {
        try {
          keySecret = decrypt(prop.encryptedPaymentToken, prop.paymentTokenIv);
        } catch (e) {
          console.error('Failed to decrypt Property Razorpay Secret for verification', e);
        }
      }
    }

    // Fallback to Company
    if (!keySecret && data.companyId) {
      const integration = await prisma.companyIntegration.findFirst({
        where: { companyId: data.companyId, provider: 'RAZORPAY', status: 'Active' },
      });
      if (integration && integration.encryptedAuthToken && integration.encryptionIv) {
        try {
          keySecret = decrypt(integration.encryptedAuthToken, integration.encryptionIv);
        } catch (e) {
          console.error('Failed to decrypt Razorpay Key Secret for verification', e);
        }
      }
    }

    if (keySecret) {
      const expectedSignature = crypto
        .createHmac('sha256', keySecret)
        .update(`${data.razorpayOrderId}|${data.razorpayPaymentId}`)
        .digest('hex');

      if (expectedSignature !== data.razorpaySignature) {
        throw new AppError('Invalid Razorpay signature. Transaction failed.', 400, 'SIGNATURE_INVALID');
      }
    }

    return this.processPayment({
      amount: data.amount,
      paymentMethod: 'Razorpay',
      referenceNumber: data.razorpayPaymentId,
      companyId: data.companyId,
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
      return filterActivePayments(payments);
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
        return filterActivePayments(hydrated);
      }
      throw err;
    }
  }

  async processPayment(data: any) {
    let tenantId = data.tenantId;
    let propertyId = data.propertyId;
    let unitId = data.unitId;
    let leaseId = data.leaseId;

    // 1. Verify tenant exists or find first tenant
    let tenant = null;
    if (data.userRole === 'Tenant' && data.userEmail) {
      tenant = await prisma.tenant.findFirst({
        where: { email: data.userEmail },
      });
      
      // Ensure online gateway is configured for Tenant direct payment
      const activeGateway = await this.getActiveGateway(data.companyId, propertyId || (tenant as any)?.propertyId || (tenant as any)?.unit?.propertyId, { roleName: 'Tenant', email: data.userEmail });
      if (!activeGateway || activeGateway.provider === 'MANUAL' || activeGateway.provider === 'COMPANY_DEFAULT') {
        throw new AppError('Online payment gateway is not configured yet. Please contact your property manager to enable online payments.', 400, 'GATEWAY_NOT_CONFIGURED');
      }
    }

    if (tenant) {
      tenantId = tenant.id;
    } else if (tenantId) {
      tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
    }

    if (!tenant && !tenantId) {
      tenant = await prisma.tenant.findFirst({ where: data.companyId ? { companyId: data.companyId } : {} });
    }

    if (tenant) {
      tenantId = tenant.id;
      if (!unitId && tenant.unitId) {
        unitId = tenant.unitId;
      }
    }

    // 2. Look for existing lease for tenant or unit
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

    if (!leaseId && unitId) {
      const unitLease = await prisma.lease.findFirst({
        where: { unitId },
        orderBy: { startDate: 'desc' },
      });
      if (unitLease) {
        leaseId = unitLease.id;
        propertyId = unitLease.propertyId;
        if (!tenantId) tenantId = unitLease.tenantId;
      }
    }

    // 3. Ensure unitId points to a REAL Unit record
    let unit = unitId ? await prisma.unit.findUnique({ where: { id: unitId } }) : null;
    if (!unit && propertyId) {
      unit = await prisma.unit.findFirst({ where: { propertyId } });
    }
    if (!unit) {
      unit = await prisma.unit.findFirst();
    }
    if (unit) {
      unitId = unit.id;
      if (!propertyId) propertyId = unit.propertyId;
    }

    // 4. Ensure propertyId points to a REAL Property record
    let property = propertyId ? await prisma.property.findUnique({ where: { id: propertyId } }) : null;
    if (!property && unit?.propertyId) {
      property = await prisma.property.findUnique({ where: { id: unit.propertyId } });
    }
    if (!property) {
      property = await prisma.property.findFirst({ where: data.companyId ? { companyId: data.companyId } : {} });
    }
    if (property) {
      propertyId = property.id;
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

    const refNum = data.referenceNumber || `REF-${Date.now()}`;

    return prisma.$transaction(async (tx: any) => {
      const existingPayment = await tx.rentPayment.findFirst({
        where: { referenceNumber: refNum },
      });
      if (existingPayment) {
        throw new AppError(`A payment with reference number "${refNum}" has already been processed.`, 400, 'DUPLICATE_PAYMENT');
      }

      const createdByValue = data.createdBy || (data.userRole === 'Tenant' ? 'Tenant Portal' : 'Manager');

      // Sanitize paymentMethod and status into strictly valid Prisma enums
      let normalizedMethod = data.paymentMethod || 'ACH';
      if (normalizedMethod === 'Offline (Partial)' || normalizedMethod === 'Offline_Partial') {
        normalizedMethod = 'Offline_Partial';
      } else if (normalizedMethod === 'Offline') {
        normalizedMethod = 'Offline';
      }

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



      if (data.invoiceId) {
        const targetInvoice = await tx.invoice.findUnique({
          where: { id: String(data.invoiceId) },
        });
        if (targetInvoice) {
          const payAmt = Number(data.amount || 0);
          const invAmt = Number(targetInvoice.amount || 0);
          const currentPaid = Number(targetInvoice.paidAmount || 0);
          const currentBal = Number(targetInvoice.balance ?? Math.max(0, invAmt - currentPaid));

          // If the invoice was created concurrently with paidAmount already set to this payment amount, do not double-count
          const isAlreadyPreApplied =
            Math.abs(currentPaid - payAmt) < 0.01 &&
            Math.abs(currentBal - Math.max(0, invAmt - payAmt)) < 0.01;

          const newPaid = isAlreadyPreApplied ? currentPaid : Math.min(invAmt, currentPaid + payAmt);
          const newBal = Math.max(0, invAmt - newPaid);
          const newStatus = newBal <= 0 ? 'Paid' : newPaid > 0 ? 'Partially Paid' : targetInvoice.status;

          await tx.invoice.update({
            where: { id: targetInvoice.id },
            data: {
              paidAmount: newPaid,
              balance: newBal,
              status: newStatus,
            },
          });
        }
      } else {
        const unpaidInvoices = await tx.invoice.findMany({
          where: { tenantId, status: { in: ['Sent', 'Overdue', 'Partially Paid', 'Unpaid', 'Draft'] } },
          orderBy: { dueDate: 'asc' },
        });

        let remainingAmount = Number(data.amount);
        for (const invoice of unpaidInvoices) {
          if (remainingAmount <= 0) break;
          const currentBalance = invoice.balance || 0;
          if (remainingAmount >= currentBalance) {
            await tx.invoice.update({
              where: { id: invoice.id },
              data: {
                paidAmount: { increment: currentBalance },
                balance: 0,
                status: 'Paid',
              },
            });
            remainingAmount -= currentBalance;
          } else {
            await tx.invoice.update({
              where: { id: invoice.id },
              data: {
                paidAmount: { increment: remainingAmount },
                balance: { decrement: remainingAmount },
                status: 'Partially Paid',
              },
            });
            remainingAmount = 0;
          }
        }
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

    return payment;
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
    const methodStr = String(existingPayment.paymentMethod || '');
    if (
      existingPayment.createdBy === 'Tenant' ||
      existingPayment.createdBy === 'Tenant Portal' ||
      ['Razorpay', 'Stripe', 'AuthorizeNet'].includes(methodStr)
    ) {
      throw new AppError('Online payments made from Tenant Portal cannot be modified.', 403, 'PAYMENT_LOCKED');
    }

    const updateData: any = {};
    if (data.amount !== undefined) updateData.amount = Number(data.amount);
    if (data.paidDate !== undefined) updateData.paidDate = new Date(data.paidDate);
    if (data.dueDate !== undefined) updateData.dueDate = new Date(data.dueDate);
    if (data.paymentMethod !== undefined) updateData.paymentMethod = data.paymentMethod;
    if (data.referenceNumber !== undefined) updateData.referenceNumber = data.referenceNumber;
    if (data.status !== undefined) updateData.status = data.status;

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

        // Sync associated invoice balance & status if any (match by invoiceId or dueDate month first)
        const payMonth = existingPayment.dueDate
          ? new Date(existingPayment.dueDate).toISOString().slice(0, 7)
          : existingPayment.paidDate
          ? new Date(existingPayment.paidDate).toISOString().slice(0, 7)
          : '';
        const tenantInvoices = await tx.invoice.findMany({
          where: {
            tenantId: existingPayment.tenantId,
          },
          orderBy: { createdAt: 'desc' },
        });
        const linkedInvoice =
          (data.invoiceId && tenantInvoices.find((inv: any) => inv.id === data.invoiceId)) ||
          (payMonth && tenantInvoices.find((inv: any) => String(inv.dueDate || '').slice(0, 7) === payMonth)) ||
          tenantInvoices[0];
        if (linkedInvoice) {
          const newPaidAmount = Math.max(0, (linkedInvoice.paidAmount || 0) + diff);
          const newBalance = Math.max(0, linkedInvoice.amount - newPaidAmount);
          const newStatus = newBalance <= 0 ? 'Paid' : (newPaidAmount > 0 ? 'Partially Paid' : 'Overdue');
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

      return tx.rentPayment.update({
        where: { id },
        data: updateData,
        include: {
          tenant: true,
          property: true,
          unit: true,
          lease: true,
        },
      });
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

    return prisma.$transaction(async (tx: any) => {
      const payMonth = payment.dueDate
        ? getNewYorkDateStr(payment.dueDate).slice(0, 7)
        : payment.paidDate
        ? getNewYorkDateStr(payment.paidDate).slice(0, 7)
        : '';
      const rawTenantInvoices = await tx.invoice.findMany({
        where: { tenantId: payment.tenantId },
        orderBy: { dueDate: 'desc' },
      });
      // Prioritize the invoice matching this payment's billing month first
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
