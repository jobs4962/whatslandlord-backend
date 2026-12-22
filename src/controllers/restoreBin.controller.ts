import { Response, NextFunction } from 'express';
import prisma from '../config/database';
import { sendSuccess } from '../utils/apiResponse';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { AppError } from '../utils/appError';
import { v4 as uuidv4 } from 'uuid';
import { getSoftDeletedSets, isDeletedUnitRecord, SoftDeletedSets } from '../utils/restoreBinFilter';
import {
  purgeLeasePermanently,
  purgeOwnerPermanently,
  purgePropertyPermanently,
  purgeTenantPermanently,
  purgeUnitPermanently,
} from '../utils/permanentDeleteHelper';
import { assertPropertyLimit, assertUnitLimit } from '../utils/companyLimits';
import { ensurePaymentAllocationsTable, reconcileTenantInvoices } from '../services/invoiceReconciliation.service';

export class RestoreBinController {
  // Ensure the table exists dynamically
  private static tableEnsured = false;
  private static async ensureTable() {
    if (this.tableEnsured) return;
    try {
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS restore_bin (
          id VARCHAR(191) PRIMARY KEY,
          entityType VARCHAR(100) NOT NULL,
          entityId VARCHAR(191) NOT NULL,
          title VARCHAR(255) NOT NULL,
          subtitle VARCHAR(255) NULL,
          data LONGTEXT NOT NULL,
          deletedBy VARCHAR(191) NULL,
          deletedByUserId VARCHAR(191) NULL,
          deletedByEmail VARCHAR(191) NULL,
          companyId VARCHAR(191) NULL,
          createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          deletedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          INDEX idx_rb_company (companyId),
          INDEX idx_rb_user (deletedByUserId),
          INDEX idx_rb_entity (entityType, entityId)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await prisma.$executeRawUnsafe(`
        ALTER TABLE restore_bin ADD COLUMN deletedByUserId VARCHAR(191) NULL;
      `).catch(() => {});
      await prisma.$executeRawUnsafe(`
        ALTER TABLE restore_bin ADD COLUMN deletedByEmail VARCHAR(191) NULL;
      `).catch(() => {});

      this.tableEnsured = true;
    } catch (e) {
      console.error('Failed to ensure restore_bin table:', e);
    }
  }

  async getAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await RestoreBinController.ensureTable();
      const companyId = req.user?.companyId;
      const userId = req.user?.userId;
      const userEmail = req.user?.email;
      const userRole = (req.user as any)?.roleName;
      const { type, search } = req.query;

      let query = 'SELECT * FROM restore_bin WHERE 1=1';
      const params: any[] = [];

      // 1. Strict Company Isolation (Never leak across companies)
      if (companyId) {
        query += ' AND companyId = ?';
        params.push(companyId);
      } else {
        query += ' AND companyId IS NULL';
      }

      // 2. Strict Manager Isolation (Manager A only sees items deleted by Manager A)
      const isSuperOrAdmin = userRole === 'Super Admin' || userRole === 'Admin' || userRole === 'Company Admin';
      if (!isSuperOrAdmin && (userId || userEmail)) {
        query += ' AND (deletedByUserId = ? OR deletedByEmail = ? OR (deletedByUserId IS NULL AND deletedBy = ?))';
        params.push(userId || '', userEmail || '', userEmail || '');
      }

      if (type && type !== 'all' && type !== 'All') {
        query += ' AND entityType = ?';
        params.push(type);
      }

      if (search && typeof search === 'string' && search.trim()) {
        query += ' AND (title LIKE ? OR subtitle LIKE ? OR entityType LIKE ?)';
        const term = `%${search.trim()}%`;
        params.push(term, term, term);
      }

      query += ' ORDER BY deletedAt DESC';

      const items: any[] = await prisma.$queryRawUnsafe(query, ...params);
      
      const seen = new Set<string>();
      const parsed: any[] = [];
      for (const item of items) {
        const uniqueKey = `${(item.entityType || '').toLowerCase()}_${item.entityId}`;
        if (seen.has(uniqueKey)) continue;
        seen.add(uniqueKey);

        let parsedData = {};
        try {
          parsedData = item.data ? JSON.parse(item.data) : {};
        } catch {
          parsedData = {};
        }
        parsed.push({
          id: item.id,
          entityType: item.entityType,
          entityId: item.entityId,
          title: item.title,
          subtitle: item.subtitle,
          deletedBy: item.deletedBy || 'Property Manager',
          deletedByUserId: item.deletedByUserId,
          deletedByEmail: item.deletedByEmail,
          companyId: item.companyId,
          deletedAt: item.deletedAt,
          createdAt: item.createdAt,
          data: parsedData,
        });
      }

      return sendSuccess({ res, data: parsed });
    } catch (error) {
      next(error);
    }
  }

  private async loadFilteredPortfolioArchive(
    propIds: string[],
    companyId: string | undefined,
    softDeleted: SoftDeletedSets
  ) {
    if (propIds.length === 0) {
      return { invoices: [] as any[], payments: [] as any[], maintenance: [] as any[] };
    }

    const cleanUnit = (val: any) => String(val || '').replace(/^unit\s+/i, '').toLowerCase().trim();
    const nonDeletedUnits = await prisma.unit
      .findMany({
        where: {
          propertyId: { in: propIds },
          ...(softDeleted.units.size > 0 ? { id: { notIn: Array.from(softDeleted.units) } } : {}),
        },
        select: { id: true, propertyId: true, unitNumber: true },
      })
      .catch(() => []);

    const activeUnitIds = new Set(nonDeletedUnits.map((u) => u.id));
    const activeUnitKeys = new Set(
      nonDeletedUnits
        .filter((u) => u.propertyId && cleanUnit(u.unitNumber))
        .map((u) => `${u.propertyId}::${cleanUnit(u.unitNumber)}`)
    );

    const activeUnitLeases =
      activeUnitIds.size > 0
        ? await prisma.lease
            .findMany({
              where: { unitId: { in: Array.from(activeUnitIds) } },
              select: { tenantId: true, propertyId: true },
            })
            .catch(() => [])
        : [];
    const activeLeaseTenantKeys = new Set(
      activeUnitLeases.filter((l) => l.tenantId && l.propertyId).map((l) => `${l.propertyId}::${l.tenantId}`)
    );

    const [invRes, payRes, srRes, inactiveTenants] = await Promise.all([
      prisma.invoice
        .findMany({
          where: { propertyId: { in: propIds }, ...(companyId ? { companyId } : {}) },
          include: { tenant: { select: { status: true } } },
          orderBy: { dueDate: 'desc' },
        })
        .catch(() => []),
      prisma.rentPayment
        .findMany({
          where: { propertyId: { in: propIds }, ...(companyId ? { companyId } : {}) },
          include: {
            tenant: { select: { firstName: true, lastName: true, status: true } },
            lease: { select: { unitId: true } },
          },
          orderBy: { paidDate: 'desc' },
        })
        .catch(() => []),
      prisma.serviceRequest
        .findMany({
          where: { propertyId: { in: propIds }, ...(companyId ? { companyId } : {}) },
          orderBy: { createdAt: 'desc' },
        })
        .catch(() => []),
      prisma.tenant
        .findMany({
          where: { status: 'Inactive' as any, ...(companyId ? { companyId } : {}) },
          select: { id: true },
        })
        .catch(() => []),
    ]);

    const inactiveTenantIds = new Set(inactiveTenants.map((t: any) => t.id));
    const isActiveTenant = (tenantId: string | null | undefined, tenantObj?: any) => {
      if (tenantId && (softDeleted.tenants.has(tenantId) || inactiveTenantIds.has(tenantId))) return false;
      if (tenantObj && String(tenantObj.status || '') === 'Inactive') return false;
      return true;
    };

    const matchesActiveUnit = (propId: string | null | undefined, unitNum: string | null | undefined, tenantId?: string | null) => {
      const cleaned = cleanUnit(unitNum);
      if (propId && cleaned) return activeUnitKeys.has(`${propId}::${cleaned}`);
      if (propId && tenantId) return activeLeaseTenantKeys.has(`${propId}::${tenantId}`);
      return false;
    };

    const invoices = invRes.filter(
      (inv: any) =>
        !softDeleted.invoices.has(inv.id) &&
        !isDeletedUnitRecord(softDeleted, inv.propertyId, inv.unitNumber) &&
        isActiveTenant(inv.tenantId, inv.tenant) &&
        matchesActiveUnit(inv.propertyId, inv.unitNumber, inv.tenantId)
    );

    const payments = payRes.filter((p: any) => {
      if (softDeleted.payments.has(p.id)) return false;
      if (!isActiveTenant(p.tenantId, p.tenant)) return false;
      const resolvedUnitId = p.unitId || p.lease?.unitId || null;
      if (resolvedUnitId) return activeUnitIds.has(resolvedUnitId);
      return Boolean(p.propertyId && p.tenantId && activeLeaseTenantKeys.has(`${p.propertyId}::${p.tenantId}`));
    });

    const maintenance = srRes.filter(
      (sr: any) =>
        !softDeleted.serviceRequests.has(sr.id) &&
        !isDeletedUnitRecord(softDeleted, sr.propertyId, sr.unitNumber) &&
        isActiveTenant(sr.tenantId) &&
        matchesActiveUnit(sr.propertyId, sr.unitNumber, sr.tenantId)
    );

    return { invoices, payments, maintenance };
  }

  async getDetails(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await RestoreBinController.ensureTable();
      const id = req.params.id as string;
      const companyId = req.user?.companyId;

      const rows: any[] = await prisma.$queryRawUnsafe(
        `SELECT * FROM restore_bin WHERE id = ? ${companyId ? 'AND (companyId = ? OR companyId IS NULL)' : ''} LIMIT 1`,
        ...(companyId ? [id, companyId] : [id])
      );

      if (!rows || rows.length === 0) {
        throw new AppError('Restore bin item not found.', 404, 'NOT_FOUND');
      }

      const item = rows[0];
      let snapshot: any = {};
      try {
        snapshot = item.data ? JSON.parse(item.data) : {};
      } catch {
        snapshot = {};
      }

      const entityType = String(item.entityType || '').toLowerCase().replace(/[\s_-]/g, '');
      const entityId = String(item.entityId || '');

      let invoices: any[] = [];
      let payments: any[] = [];
      let maintenance: any[] = [];

      if (entityType === 'unit') {
        const softDeleted = await getSoftDeletedSets(companyId || undefined);
        const unit = await prisma.unit.findUnique({
          where: { id: entityId },
          include: { property: true },
        }).catch(() => null);

        const propId = unit?.propertyId || snapshot?.propertyId;
        const unitNum = String(unit?.unitNumber || snapshot?.unitNumber || '').trim();
        const bareUnit = unitNum.replace(/^unit\s+/i, '').trim();
        const unitVariants = Array.from(new Set([unitNum, bareUnit, bareUnit ? `Unit ${bareUnit}` : ''].filter(Boolean)));

        const [invRes, payRes, srRes] = await Promise.all([
          propId && unitVariants.length > 0
            ? prisma.invoice.findMany({
                where: { propertyId: propId, unitNumber: { in: unitVariants }, ...(companyId ? { companyId } : {}) },
                orderBy: { dueDate: 'desc' },
              }).catch(() => [])
            : [],
          prisma.rentPayment.findMany({
            where: { unitId: entityId, ...(companyId ? { companyId } : {}) },
            include: { tenant: { select: { firstName: true, lastName: true } } },
            orderBy: { paidDate: 'desc' },
          }).catch(() => []),
          propId && unitVariants.length > 0
            ? prisma.serviceRequest.findMany({
                where: { propertyId: propId, unitNumber: { in: unitVariants }, ...(companyId ? { companyId } : {}) },
                orderBy: { createdAt: 'desc' },
              }).catch(() => [])
            : [],
        ]);
        invoices = invRes.filter((inv: any) => !softDeleted.invoices.has(inv.id));
        payments = payRes.filter((p: any) => !softDeleted.payments.has(p.id));
        maintenance = srRes.filter((sr: any) => !softDeleted.serviceRequests.has(sr.id));
      } else if (entityType === 'tenant') {
        const softDeleted = await getSoftDeletedSets(companyId || undefined);
        const [invRes, payRes, srRes] = await Promise.all([
          prisma.invoice.findMany({
            where: { tenantId: entityId, ...(companyId ? { companyId } : {}) },
            orderBy: { dueDate: 'desc' },
          }).catch(() => []),
          prisma.rentPayment.findMany({
            where: { tenantId: entityId, ...(companyId ? { companyId } : {}) },
            include: { tenant: { select: { firstName: true, lastName: true } } },
            orderBy: { paidDate: 'desc' },
          }).catch(() => []),
          prisma.serviceRequest.findMany({
            where: { tenantId: entityId, ...(companyId ? { companyId } : {}) },
            orderBy: { createdAt: 'desc' },
          }).catch(() => []),
        ]);
        invoices = invRes.filter(
          (inv: any) =>
            !softDeleted.invoices.has(inv.id) &&
            !(inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId))) &&
            !isDeletedUnitRecord(softDeleted, inv.propertyId, inv.unitNumber)
        );
        payments = payRes.filter(
          (p: any) =>
            !softDeleted.payments.has(p.id) &&
            !(p.propertyId && (softDeleted.properties.has(p.propertyId) || softDeleted.inactiveProperties.has(p.propertyId))) &&
            !(p.unitId && softDeleted.units.has(p.unitId))
        );
        maintenance = srRes.filter(
          (sr: any) =>
            !softDeleted.serviceRequests.has(sr.id) &&
            !(sr.propertyId && (softDeleted.properties.has(sr.propertyId) || softDeleted.inactiveProperties.has(sr.propertyId))) &&
            !isDeletedUnitRecord(softDeleted, sr.propertyId, sr.unitNumber)
        );
      } else if (entityType === 'property') {
        const softDeleted = await getSoftDeletedSets(companyId || undefined);
        const filtered = await this.loadFilteredPortfolioArchive([entityId], companyId, softDeleted);
        invoices = filtered.invoices;
        payments = filtered.payments;
        maintenance = filtered.maintenance;
      } else if (entityType === 'lease') {
        const payRes = await prisma.rentPayment.findMany({
          where: { leaseId: entityId, ...(companyId ? { companyId } : {}) },
          include: { tenant: { select: { firstName: true, lastName: true } } },
          orderBy: { paidDate: 'desc' },
        }).catch(() => []);
        payments = payRes;
        if (snapshot?.tenantId && snapshot?.propertyId) {
          invoices = await prisma.invoice.findMany({
            where: { tenantId: snapshot.tenantId, propertyId: snapshot.propertyId, ...(companyId ? { companyId } : {}) },
            orderBy: { dueDate: 'desc' },
          }).catch(() => []);
        }
      } else if (entityType === 'invoice') {
        const inv = await prisma.invoice.findUnique({ where: { id: entityId } }).catch(() => null);
        const targetInv = inv || ((snapshot?.id || snapshot?.amount !== undefined) ? snapshot : null);
        if (targetInv) {
          invoices = [targetInv];
          const tId = targetInv.tenantId;
          const dueMonth = targetInv.dueDate ? String(targetInv.dueDate).slice(0, 7) : '';
          if (tId) {
            const tenantPays = await prisma.rentPayment.findMany({
              where: { tenantId: tId, ...(companyId ? { companyId } : {}) },
              include: { tenant: { select: { firstName: true, lastName: true } } },
              orderBy: { paidDate: 'desc' },
            }).catch(() => []);
            payments = dueMonth
              ? tenantPays.filter((p: any) => {
                  const pMonth = p.dueDate ? new Date(p.dueDate).toISOString().slice(0, 7) : (p.paidDate ? new Date(p.paidDate).toISOString().slice(0, 7) : '');
                  return pMonth === dueMonth;
                })
              : tenantPays;
          }
        }
      } else if (entityType === 'payment' || entityType === 'rentpayment') {
        const pay = await prisma.rentPayment.findUnique({
          where: { id: entityId },
          include: { tenant: { select: { firstName: true, lastName: true } }, unit: { select: { unitNumber: true } }, property: { select: { name: true } } },
        }).catch(() => null);
        const targetPay = pay || ((snapshot?.id || snapshot?.amount !== undefined) ? snapshot : null);
        if (targetPay) {
          payments = [targetPay];
          const tId = targetPay.tenantId;
          const pDate = targetPay.dueDate || targetPay.paidDate;
          const payMonth = pDate && !isNaN(new Date(pDate).getTime()) ? new Date(pDate).toISOString().slice(0, 7) : '';
          if (tId) {
            const tenantInvs = await prisma.invoice.findMany({
              where: { tenantId: tId, ...(companyId ? { companyId } : {}) },
              orderBy: { dueDate: 'desc' },
            }).catch(() => []);
            invoices = payMonth
              ? tenantInvs.filter((inv: any) => String(inv.dueDate || '').slice(0, 7) === payMonth)
              : tenantInvs;
          }
        }
      } else if (entityType === 'owner') {
        const softDeleted = await getSoftDeletedSets(companyId || undefined);
        const snapshotPropIds = Array.isArray(snapshot?.properties)
          ? snapshot.properties.map((p: any) => (typeof p === 'string' ? p : p?.id)).filter(Boolean)
          : [];
        const dbProps = await prisma.property.findMany({
          where: {
            OR: [
              { ownerId: entityId },
              ...(snapshotPropIds.length > 0 ? [{ id: { in: snapshotPropIds } }] : []),
            ],
            ...(companyId ? { companyId } : {}),
          },
          select: { id: true, status: true },
        }).catch(() => []);
        const inactivePropIds = new Set(dbProps.filter((p) => p.status === ('Inactive' as any)).map((p) => p.id));
        const ownerPropIds = Array.from(new Set([...snapshotPropIds, ...dbProps.map((p) => p.id)])).filter(
          (pid) => !softDeleted.properties.has(pid) && !inactivePropIds.has(pid)
        );
        if (ownerPropIds.length > 0) {
          const filtered = await this.loadFilteredPortfolioArchive(ownerPropIds, companyId, softDeleted);
          invoices = filtered.invoices;
          payments = filtered.payments;
          maintenance = filtered.maintenance;
        }
      } else if (entityType === 'workorder' || entityType === 'servicerequest') {
        if (entityType === 'servicerequest') {
          const sr = await prisma.serviceRequest.findUnique({ where: { id: entityId } }).catch(() => null);
          maintenance = sr ? [sr] : (snapshot?.title ? [snapshot] : []);
        } else {
          const wo = await prisma.workOrder.findUnique({ where: { id: entityId } }).catch(() => null);
          maintenance = wo ? [wo] : (snapshot?.title ? [snapshot] : []);
        }
      }

      const activeInvoices = invoices.filter((i: any) => !['Cancelled', 'Void'].includes(String(i.status || '')));
      const totalInvoiced = Number(activeInvoices.reduce((s: number, i: any) => s + Number(i.amount || 0), 0).toFixed(2));
      const totalOutstanding = Number(
        activeInvoices.reduce((s: number, i: any) => {
          if (String(i.status || '').toLowerCase() === 'paid') return s;
          const bal = i.balance !== null && i.balance !== undefined
            ? Number(i.balance)
            : Math.max(0, Number(i.amount || 0) - Number(i.paidAmount || 0));
          return s + Math.max(0, bal);
        }, 0).toFixed(2)
      );
      const clearedPayments = payments.filter((p: any) => ['Paid', 'PartiallyPaid', 'Partially Paid', 'Completed'].includes(String(p.status || '')));
      const paymentsPaidSum = Number(clearedPayments.reduce((s: number, p: any) => s + Number(p.amount || 0), 0).toFixed(2));
      const invoicesPaidSum = Number(activeInvoices.reduce((s: number, i: any) => s + Math.max(0, Number(i.paidAmount || 0)), 0).toFixed(2));
      const totalPaid = paymentsPaidSum > 0 ? paymentsPaidSum : invoicesPaidSum;

      return sendSuccess({
        res,
        data: {
          item: {
            id: item.id,
            entityType: item.entityType,
            entityId: item.entityId,
            title: item.title,
            subtitle: item.subtitle,
            deletedBy: item.deletedBy || 'Property Manager',
            deletedAt: item.deletedAt,
          },
          snapshot,
          summary: {
            totalInvoiced,
            totalPaid,
            totalOutstanding,
            invoiceCount: activeInvoices.length,
            paymentCount: clearedPayments.length,
            maintenanceCount: maintenance.length,
          },
          invoices: activeInvoices.map((i: any) => ({
            id: i.id,
            tenantName: i.tenantName || 'Resident',
            unitNumber: i.unitNumber || '',
            dueDate: i.dueDate ? String(i.dueDate).split('T')[0] : 'N/A',
            amount: Number(i.amount || 0),
            paidAmount: Number(i.paidAmount || 0),
            balance: i.balance !== null && i.balance !== undefined ? Number(i.balance) : Math.max(0, Number(i.amount || 0) - Number(i.paidAmount || 0)),
            status: i.status || 'Overdue',
          })),
          payments: payments.map((p: any) => ({
            id: p.id,
            tenantName: p.tenant ? `${p.tenant.firstName || ''} ${p.tenant.lastName || ''}`.trim() : (p.tenantName || 'Resident'),
            paidDate: p.paidDate ? new Date(p.paidDate).toISOString().split('T')[0] : (p.dueDate ? new Date(p.dueDate).toISOString().split('T')[0] : 'N/A'),
            amount: Number(p.amount || 0),
            paymentMethod: p.paymentMethod || 'Offline',
            referenceNumber: p.referenceNumber || '',
            status: p.status || 'Paid',
          })),
          maintenance: maintenance.map((m: any) => ({
            id: m.id,
            title: m.title || 'Maintenance Request',
            priority: m.priority || 'Medium',
            status: m.status || 'Open',
            cost: Number(m.actualCost ?? m.labourCost ?? m.cost ?? 0) + Number(m.extraExpenses || 0) + Number(m.materialsCost || 0),
            createdAt: m.createdAt ? new Date(m.createdAt).toISOString().split('T')[0] : 'N/A',
          })),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async softDelete(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await RestoreBinController.ensureTable();
      const companyId = req.user?.companyId;
      const { entityType, entityId, title, subtitle, data, deletedBy, deletedAt } = req.body;

      if (!entityType || !entityId) {
        throw new AppError('entityType and entityId are required', 400);
      }

      // Remove any pre-existing bin records for this exact entity to prevent duplicates
      try {
        await prisma.$executeRawUnsafe(
          'DELETE FROM restore_bin WHERE entityType = ? AND entityId = ?',
          entityType,
          entityId
        );
      } catch (e) {
        console.warn('Failed to clean previous restore_bin duplicate:', e);
      }

      const id = uuidv4();
      const userObj = req.user as any;
      const userId = req.user?.userId || null;
      const userEmail = req.user?.email || null;
      const userIdentifier =
        deletedBy ||
        (userObj ? `${userObj.firstName || ''} ${userObj.lastName || ''}`.trim() : '') ||
        userEmail ||
        'Property Manager';
      const parsedDataObj = typeof data === 'string'
        ? (() => { try { return JSON.parse(data); } catch { return {}; } })()
        : { ...(data || {}) };

      if (entityType === 'Unit' && !parsedDataObj.previousTenantId) {
        const assignedTenant = await prisma.tenant.findFirst({
          where: { unitId: entityId },
          select: { id: true },
        }).catch(() => null);
        if (assignedTenant?.id) parsedDataObj.previousTenantId = assignedTenant.id;
      } else if (entityType === 'Tenant' && !parsedDataObj.previousUnitId) {
        const tenantRec = await prisma.tenant.findUnique({
          where: { id: entityId },
          select: { unitId: true },
        }).catch(() => null);
        if (tenantRec?.unitId) parsedDataObj.previousUnitId = tenantRec.unitId;
      }

      const serializedData = JSON.stringify(parsedDataObj);
      const now = new Date();
      const itemDeletedAt = deletedAt ? new Date(deletedAt) : now;

      await prisma.$executeRawUnsafe(
        `INSERT INTO restore_bin (id, entityType, entityId, title, subtitle, data, deletedBy, deletedByUserId, deletedByEmail, companyId, createdAt, deletedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        entityType,
        entityId,
        title || `${entityType} #${entityId.substring(0, 8)}`,
        subtitle || '',
        serializedData,
        userIdentifier,
        userId,
        userEmail,
        companyId || null,
        now,
        itemDeletedAt
      );

      // Perform soft delete on the source entity if applicable
      try {
        if (entityType === 'Property') {
          await prisma.property.update({
            where: { id: entityId },
            data: { status: 'Deleted' },
          }).catch(() => {});
        } else if (entityType === 'Unit') {
          await prisma.unit.update({
            where: { id: entityId },
            data: { status: 'UnderMaintenance' as any },
          }).catch(() => {});
          await prisma.tenant.updateMany({
            where: { unitId: entityId },
            data: { unitId: null, previousBalance: 0, openingBalance: 0 },
          }).catch(() => {});
        } else if (entityType === 'Tenant') {
          const tenantRec = await prisma.tenant.findUnique({
            where: { id: entityId },
            select: { unitId: true },
          }).catch(() => null);
          await prisma.tenant.update({
            where: { id: entityId },
            data: { status: 'Inactive' as any, unitId: null },
          }).catch(() => {});
          if (tenantRec?.unitId) {
            await prisma.unit.update({
              where: { id: tenantRec.unitId },
              data: { status: 'Vacant' as any },
            }).catch(() => {});
          }
        } else if (entityType === 'Lease') {
          await prisma.lease.update({
            where: { id: entityId },
            data: { status: 'Terminated' as any },
          }).catch(() => {});
        } else if (entityType === 'Invoice' || entityType === 'Payment' || entityType === 'RentPayment') {
          const affectedTenantId = parsedDataObj.tenantId || parsedDataObj.tenant?.id || parsedDataObj.rawPayment?.tenantId || null;
          if (affectedTenantId && affectedTenantId !== 'default') {
            await reconcileTenantInvoices(String(affectedTenantId), prisma, {
              companyId: companyId || parsedDataObj.companyId || null,
            });
          }
        }
      } catch (e) {
        console.warn('Soft-delete status update on source entity ignored:', e);
      }

      return sendSuccess({
        res,
        statusCode: 201,
        message: 'Item moved to Restore Bin',
        data: {
          id,
          entityType,
          entityId,
          title: title || `${entityType} #${entityId.substring(0, 8)}`,
          subtitle: subtitle || '',
          deletedBy: userIdentifier,
          companyId,
          deletedAt: now,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  private async evaluateRestoreConflict(item: any, entityData: any) {
    const entityType = String(item.entityType || '');
    const entityId = String(item.entityId || '');

    if (entityType === 'Unit') {
      const unit = await prisma.unit.findUnique({
        where: { id: entityId },
        include: { leases: { orderBy: { startDate: 'desc' }, take: 1 } },
      }).catch(() => null);

      const prevTenantId = entityData?.previousTenantId || entityData?.tenantId || unit?.leases?.[0]?.tenantId || null;
      if (prevTenantId) {
        const prevTenant = await prisma.tenant.findUnique({
          where: { id: prevTenantId },
          select: { id: true, firstName: true, lastName: true, unitId: true, status: true },
        }).catch(() => null);
        if (prevTenant && prevTenant.unitId && prevTenant.unitId !== entityId) {
          const tName = `${prevTenant.firstName || ''} ${prevTenant.lastName || ''}`.trim() || 'Previous tenant';
          return {
            hasConflict: true,
            warningMessage: `Previous tenant "${tName}" is now assigned to another unit. Restoring this unit will set it to Vacant and permanently delete its old leases, invoices, payments, and maintenance records so there is no data conflict.`,
          };
        }
      }
      const otherTenantOnUnit = await prisma.tenant.findFirst({
        where: { unitId: entityId, status: { not: 'Inactive' }, ...(prevTenantId ? { id: { not: prevTenantId } } : {}) },
      }).catch(() => null);
      if (otherTenantOnUnit) {
        return {
          hasConflict: true,
          warningMessage: `This unit already has another active tenant assigned. Restoring will keep the unit clean and permanently delete conflicting old leases, invoices, payments, and maintenance records.`,
        };
      }
    } else if (entityType === 'Tenant') {
      const softDeleted = await getSoftDeletedSets(item.companyId || undefined);
      const prevUnitId = entityData?.previousUnitId || entityData?.unitId || null;
      if (prevUnitId && !softDeleted.units.has(prevUnitId)) {
        const prevUnit = await prisma.unit.findUnique({
          where: { id: prevUnitId },
          include: { property: { select: { id: true, status: true, ownerId: true } } },
        }).catch(() => null);
        const isParentDeletedOrInactive =
          !prevUnit ||
          !prevUnit.property ||
          softDeleted.properties.has(prevUnit.propertyId) ||
          prevUnit.property.status === 'Deleted' ||
          prevUnit.property.status === 'Inactive' ||
          (prevUnit.property.ownerId && softDeleted.owners.has(prevUnit.property.ownerId));
        if (!isParentDeletedOrInactive) {
          const currentOccupant = await prisma.tenant.findFirst({
            where: { unitId: prevUnitId, id: { not: entityId }, status: { not: 'Inactive' } },
            select: { id: true, firstName: true, lastName: true },
          }).catch(() => null);
          if (currentOccupant || prevUnit.status === 'Occupied') {
            return {
              hasConflict: true,
              warningMessage: `Previous unit "${prevUnit.unitNumber || 'Unit'}" is now occupied by another tenant. Restoring this tenant will set them as Unassigned and permanently delete their old leases, invoices, payments, and maintenance records to prevent data collapse.`,
            };
          }
        }
      }
    } else if (entityType === 'Owner') {
      const softDeleted = await getSoftDeletedSets(item.companyId || undefined);
      const snapshotPropIds = Array.isArray(entityData?.properties)
        ? entityData.properties.map((p: any) => (typeof p === 'string' ? p : p?.id)).filter(Boolean)
        : [];
      const ownerProps = await prisma.property.findMany({
        where: {
          OR: [
            { ownerId: entityId },
            ...(snapshotPropIds.length > 0 ? [{ id: { in: snapshotPropIds } }] : []),
          ],
        },
        include: {
          units: {
            include: {
              leases: { orderBy: { startDate: 'desc' }, take: 1 },
            },
          },
        },
      }).catch(() => []);

      const activeOwnerProps = ownerProps.filter(
        (p) => !softDeleted.properties.has(p.id) && p.status !== ('Inactive' as any)
      );
      const ownerUnitIds = new Set<string>();
      const unitTenantPairs: Array<{ unitId: string; unitNumber: string; tenantId: string }> = [];
      const savedMap: Array<{ unitId: string; unitNumber: string; tenantId: string | null }> = Array.isArray(entityData?.ownerUnitTenants)
        ? entityData.ownerUnitTenants
        : [];

      for (const p of activeOwnerProps) {
        for (const u of p.units || []) {
          if (softDeleted.units.has(u.id)) continue;
          ownerUnitIds.add(u.id);
          const fromSnapshot = savedMap.find((m) => m.unitId === u.id)?.tenantId;
          const prevTId = fromSnapshot || u.leases?.[0]?.tenantId || null;
          if (prevTId) {
            unitTenantPairs.push({ unitId: u.id, unitNumber: u.unitNumber, tenantId: prevTId });
          }
        }
      }

      if (unitTenantPairs.length > 0) {
        const tenantIds = Array.from(new Set(unitTenantPairs.map((x) => x.tenantId)));
        const tenantsNow = await prisma.tenant.findMany({
          where: { id: { in: tenantIds } },
          select: { id: true, firstName: true, lastName: true, unitId: true },
        }).catch(() => []);

        for (const pair of unitTenantPairs) {
          const tNow = tenantsNow.find((t) => t.id === pair.tenantId);
          if (tNow && tNow.unitId && !ownerUnitIds.has(tNow.unitId)) {
            const tName = `${tNow.firstName || ''} ${tNow.lastName || ''}`.trim() || 'Previous tenant';
            return {
              hasConflict: true,
              warningMessage: `Previous tenant "${tName}" from Unit ${pair.unitNumber} is now assigned to another unit. Restoring this owner will set conflicted units to fresh Vacant and permanently delete their old billing/leases so there is no data conflict.`,
            };
          }
        }
      }
    }

    return { hasConflict: false, warningMessage: null };
  }

  async checkRestore(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await RestoreBinController.ensureTable();
      const id = req.params.id as string;
      const companyId = req.user?.companyId;

      const items: any[] = await prisma.$queryRawUnsafe(
        `SELECT * FROM restore_bin WHERE id = ? ${companyId ? 'AND (companyId = ? OR companyId IS NULL)' : ''} LIMIT 1`,
        ...(companyId ? [id, companyId] : [id])
      );

      if (!items || items.length === 0) {
        throw new AppError('Item not found in Restore Bin', 404);
      }

      const item = items[0];
      let entityData: any = {};
      try {
        entityData = JSON.parse(item.data);
      } catch {
        entityData = {};
      }

      const result = await this.evaluateRestoreConflict(item, entityData);
      return sendSuccess({ res, data: result });
    } catch (error) {
      next(error);
    }
  }

  async restore(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await RestoreBinController.ensureTable();
      const id = req.params.id as string;
      const companyId = req.user?.companyId;

      const items: any[] = await prisma.$queryRawUnsafe(
        `SELECT * FROM restore_bin WHERE id = ? ${companyId ? 'AND companyId = ?' : 'AND companyId IS NULL'} LIMIT 1`,
        ...(companyId ? [id, companyId] : [id])
      );

      if (!items || items.length === 0) {
        throw new AppError('Item not found in Restore Bin', 404);
      }

      const item = items[0];
      let entityData: any = {};
      try {
        entityData = JSON.parse(item.data);
      } catch {
        entityData = {};
      }

      // Restore based on entityType
      const { entityType, entityId } = item;

      if (entityType === 'Property') {
        const existing = await prisma.property.findUnique({ where: { id: entityId } }).catch(() => null);
        const softDeleted = await getSoftDeletedSets(item.companyId || companyId || undefined);
        const linkedOwnerId = existing?.ownerId || entityData.ownerId || null;
        if (linkedOwnerId && softDeleted.owners.has(linkedOwnerId)) {
          throw new AppError(
            'Cannot restore property because its linked Owner is currently in the Restore Bin. Restore the Owner first.',
            400
          );
        }
        const targetCompanyId = item.companyId || companyId || existing?.companyId || undefined;
        const targetPropStatus = existing
          ? (entityData.status && entityData.status !== 'Deleted' ? entityData.status : 'Active')
          : 'Active';
        if (targetCompanyId && targetPropStatus !== 'Inactive' && targetPropStatus !== 'Deleted') {
          await assertPropertyLimit(targetCompanyId, 1);
        }
        if (existing) {
          await prisma.property.update({
            where: { id: entityId },
            data: { status: entityData.status && entityData.status !== 'Deleted' ? entityData.status : 'Active' },
          });
        } else {
          await (prisma.property.create as any)({
            data: {
              id: entityId,
              name: entityData.name || item.title || 'Restored Property',
              address: entityData.address || entityData.streetAddress || item.subtitle || '',
              type: entityData.type || 'Apartment',
              status: 'Active',
              ownerId: entityData.ownerId || null,
              companyId: item.companyId || companyId || null,
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored property in DB:', err);
          });
        }
      } else if (entityType === 'Unit') {
        const existing = await prisma.unit.findUnique({
          where: { id: entityId },
          include: { property: { select: { id: true, status: true, ownerId: true } } },
        }).catch(() => null);
        const softDeleted = await getSoftDeletedSets(item.companyId || companyId || undefined);
        const linkedPropId = existing?.propertyId || entityData.propertyId || null;
        if (linkedPropId) {
          const propRec =
            existing?.property ||
            (await prisma.property
              .findUnique({ where: { id: linkedPropId }, select: { id: true, status: true, ownerId: true } })
              .catch(() => null));
          if (!propRec) {
            throw new AppError('Cannot restore unit because its parent Property no longer exists.', 400);
          }
          if (softDeleted.properties.has(linkedPropId) || propRec.status === 'Deleted' || propRec.status === 'Inactive') {
            throw new AppError(
              'Cannot restore unit because its parent Property or Owner is currently deleted or inactive. Restore the Owner/Property first.',
              400
            );
          }
          if (propRec.ownerId && softDeleted.owners.has(propRec.ownerId)) {
            throw new AppError(
              'Cannot restore unit because its linked Owner is currently in the Restore Bin. Restore the Owner first.',
              400
            );
          }
        }
        const targetUnitCompanyId = item.companyId || companyId || undefined;
        if (targetUnitCompanyId) {
          await assertUnitLimit(targetUnitCompanyId, 1);
        }
        const conflictCheck = await this.evaluateRestoreConflict(item, entityData);
        const purgeConflicts = Boolean(req.body?.purgeConflicts) || conflictCheck.hasConflict;

        if (purgeConflicts && existing) {
          const bareUnit = String(existing.unitNumber || '').replace(/^unit\s+/i, '').trim();
          const unitVariants = Array.from(new Set([existing.unitNumber, bareUnit, bareUnit ? `Unit ${bareUnit}` : ''].filter(Boolean)));
          await prisma.$transaction(async (tx) => {
            if (existing.propertyId && unitVariants.length > 0) {
              await tx.invoice.deleteMany({ where: { propertyId: existing.propertyId, unitNumber: { in: unitVariants } } });
              await tx.serviceRequest.deleteMany({ where: { propertyId: existing.propertyId, unitNumber: { in: unitVariants } } });
            }
            await tx.rentPayment.deleteMany({ where: { unitId: entityId } });
            await tx.lease.deleteMany({ where: { unitId: entityId } });
            await tx.unit.update({ where: { id: entityId }, data: { status: 'Vacant' as any } });
          }).catch((err: any) => {
            console.error('Failed to purge conflicts while restoring unit:', err);
          });
        } else if (existing) {
          const prevTenantId = entityData.previousTenantId || entityData.tenantId || null;
          let restoredStatus = entityData.status && entityData.status !== 'Inactive' ? entityData.status : 'Vacant';
          if (prevTenantId) {
            const prevTenant = await prisma.tenant.findUnique({ where: { id: prevTenantId }, select: { id: true, unitId: true, status: true } }).catch(() => null);
            if (prevTenant && !prevTenant.unitId && prevTenant.status !== 'Inactive' && !softDeleted.tenants.has(prevTenant.id)) {
              await prisma.tenant.update({ where: { id: prevTenant.id }, data: { unitId: entityId } }).catch(() => {});
              restoredStatus = 'Occupied';
            }
          }
          await prisma.unit.update({
            where: { id: entityId },
            data: { status: restoredStatus as any },
          });
        } else {
          await (prisma.unit.create as any)({
            data: {
              id: entityId,
              unitNumber: entityData.unitNumber || item.title?.replace('Unit ', '') || '101',
              propertyId: entityData.propertyId || null,
              status: 'Vacant',
              rentAmount: entityData.rentAmount || 0,
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored unit in DB:', err);
          });
        }
      } else if (entityType === 'Tenant') {
        const conflictCheck = await this.evaluateRestoreConflict(item, entityData);
        const purgeConflicts = Boolean(req.body?.purgeConflicts) || conflictCheck.hasConflict;
        const existing = await prisma.tenant.findUnique({ where: { id: entityId } }).catch(() => null);

        if (purgeConflicts && existing) {
          await prisma.$transaction(async (tx) => {
            await tx.invoice.deleteMany({ where: { tenantId: entityId } });
            await tx.rentPayment.deleteMany({ where: { tenantId: entityId } });
            await tx.lease.deleteMany({ where: { tenantId: entityId } });
            await tx.serviceRequest.deleteMany({ where: { tenantId: entityId } });
            await tx.tenant.update({ where: { id: entityId }, data: { status: 'Active' as any, unitId: null } });
          }).catch((err: any) => {
            console.error('Failed to purge conflicts while restoring tenant:', err);
          });
        } else if (existing) {
          const softDeleted = await getSoftDeletedSets(item.companyId || companyId || undefined);
          const prevUnitId = entityData.previousUnitId || entityData.unitId || null;
          let restoredUnitId: string | null = null;
          if (prevUnitId && !softDeleted.units.has(prevUnitId)) {
            const prevUnit = await prisma.unit.findUnique({
              where: { id: prevUnitId },
              include: { property: { select: { id: true, status: true, ownerId: true } } },
            }).catch(() => null);
            const isParentDeletedOrInactive =
              !prevUnit ||
              !prevUnit.property ||
              softDeleted.properties.has(prevUnit.propertyId) ||
              prevUnit.property.status === 'Deleted' ||
              prevUnit.property.status === 'Inactive' ||
              (prevUnit.property.ownerId && softDeleted.owners.has(prevUnit.property.ownerId));
            if (prevUnit && !isParentDeletedOrInactive && prevUnit.status !== 'Occupied') {
              restoredUnitId = prevUnit.id;
              await prisma.unit.update({ where: { id: prevUnit.id }, data: { status: 'Occupied' as any } }).catch(() => {});
            }
          }
          await prisma.tenant.update({
            where: { id: entityId },
            data: {
              status: (entityData.status && entityData.status !== 'Inactive' ? entityData.status : 'Active') as any,
              unitId: restoredUnitId,
            },
          });
        } else {
          const resolvedFirstName = entityData.firstName || item.title?.split(' ')[0] || 'Tenant';
          const resolvedLastName = entityData.lastName || item.title?.split(' ').slice(1).join(' ') || 'User';
          const resolvedEmail = entityData.email || `${entityId.substring(0, 8)}@example.com`;
          await (prisma.tenant.create as any)({
            data: {
              id: entityId,
              firstName: resolvedFirstName,
              lastName: resolvedLastName,
              email: resolvedEmail,
              phone: entityData.phone || '',
              unitId: entityData.unitId || null,
              status: 'Active',
              companyId: item.companyId || companyId || null,
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored tenant in DB:', err);
          });
        }
      } else if (entityType === 'Lease') {
        const existing = await prisma.lease.findUnique({
          where: { id: entityId },
          include: {
            property: { select: { id: true, status: true, ownerId: true } },
            unit: { select: { id: true, status: true } },
            tenant: { select: { id: true, status: true } },
          },
        }).catch(() => null);
        const softDeleted = await getSoftDeletedSets(item.companyId || companyId || undefined);
        const linkedPropId = existing?.propertyId || entityData.propertyId || null;
        const linkedUnitId = existing?.unitId || entityData.unitId || null;
        const linkedTenantId = existing?.tenantId || entityData.tenantId || null;

        if (linkedPropId) {
          const propRec =
            existing?.property ||
            (await prisma.property
              .findUnique({ where: { id: linkedPropId }, select: { id: true, status: true, ownerId: true } })
              .catch(() => null));
          if (!propRec) {
            throw new AppError('Cannot restore lease because its parent Property no longer exists.', 400);
          }
          if (softDeleted.properties.has(linkedPropId) || propRec.status === 'Deleted' || propRec.status === 'Inactive') {
            throw new AppError(
              'Cannot restore lease while its linked Property or Owner is deleted or inactive. Restore the Owner/Property first.',
              400
            );
          }
          if (propRec.ownerId && softDeleted.owners.has(propRec.ownerId)) {
            throw new AppError(
              'Cannot restore lease while its linked Owner is in the Restore Bin. Restore the Owner first.',
              400
            );
          }
        }
        if (linkedUnitId) {
          const unitRec =
            existing?.unit ||
            (await prisma.unit.findUnique({ where: { id: linkedUnitId }, select: { id: true, status: true } }).catch(() => null));
          if (!unitRec) {
            throw new AppError('Cannot restore lease because its linked Unit no longer exists.', 400);
          }
          if (softDeleted.units.has(linkedUnitId)) {
            throw new AppError(
              'Cannot restore lease while its linked Unit is in the Restore Bin. Restore the Unit first.',
              400
            );
          }
        }
        if (linkedTenantId) {
          const tenantRec =
            existing?.tenant ||
            (await prisma.tenant.findUnique({ where: { id: linkedTenantId }, select: { id: true, status: true } }).catch(() => null));
          if (!tenantRec) {
            throw new AppError('Cannot restore lease because its linked Resident no longer exists.', 400);
          }
          if (softDeleted.tenants.has(linkedTenantId) || tenantRec.status === 'Inactive') {
            throw new AppError(
              'Cannot restore lease while its linked Resident is deleted or inactive. Restore or reactivate the Resident first.',
              400
            );
          }
        }

        if (existing) {
          await prisma.lease.update({
            where: { id: entityId },
            data: { status: (entityData.status && entityData.status !== 'Terminated' ? entityData.status : 'Active') as any },
          });
        } else {
          await (prisma.lease.create as any)({
            data: {
              id: entityId,
              tenantId: entityData.tenantId,
              propertyId: entityData.propertyId,
              unitId: entityData.unitId,
              startDate: entityData.startDate ? new Date(entityData.startDate) : new Date(),
              endDate: entityData.endDate ? new Date(entityData.endDate) : new Date(Date.now() + 365*24*60*60*1000),
              rentAmount: entityData.rentAmount || 0,
              status: 'Active',
              companyId: item.companyId || companyId || null,
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored lease in DB:', err);
          });
        }
      } else if (entityType === 'Owner') {
        const conflictCheck = await this.evaluateRestoreConflict(item, entityData);
        const purgeConflicts = Boolean(req.body?.purgeConflicts) || conflictCheck.hasConflict;

        const existing = await prisma.owner.findUnique({ where: { id: entityId } }).catch(() => null);
        if (!existing) {
          const resolvedName = entityData.name || `${entityData.firstName || ''} ${entityData.lastName || ''}`.trim() || item.title || 'Restored Owner';
          const resolvedEmail = entityData.email || `${entityId.substring(0, 8)}@example.com`;
          await prisma.owner.create({
            data: {
              id: entityId,
              name: resolvedName,
              email: resolvedEmail,
              phone: entityData.phone || '',
              payoutMethod: entityData.payoutMethod || 'ACH/Direct Deposit',
              companyId: item.companyId || companyId || null,
            },
          }).catch((err) => {
            console.error('Failed to recreate restored owner in DB:', err);
          });
        }

        const snapshotPropIds = Array.isArray(entityData.properties)
          ? entityData.properties.map((p: any) => (typeof p === 'string' ? p : p?.id)).filter(Boolean)
          : [];

        const ownerProps = await prisma.property.findMany({
          where: {
            OR: [
              { ownerId: entityId },
              ...(snapshotPropIds.length > 0 ? [{ id: { in: snapshotPropIds } }] : []),
            ],
            ...(companyId ? { companyId } : {}),
          },
          include: {
            units: {
              include: {
                leases: { orderBy: { startDate: 'desc' }, take: 1 },
              },
            },
          },
        }).catch(() => []);

        const softDeleted = await getSoftDeletedSets(item.companyId || companyId || undefined);
        const restorableProps = ownerProps.filter(
          (p) => !softDeleted.properties.has(p.id) && p.status !== ('Inactive' as any)
        );
        const allPropIds = restorableProps.map((p) => p.id);
        if (allPropIds.length > 0) {
          await prisma.property.updateMany({
            where: { id: { in: allPropIds } },
            data: { ownerId: entityId, status: 'Active' as any },
          }).catch(() => {});
        }

        const savedMap: Array<{ unitId: string; unitNumber: string; tenantId: string | null }> = Array.isArray(entityData?.ownerUnitTenants)
          ? entityData.ownerUnitTenants
          : [];
        const ownerUnitIds = new Set(
          restorableProps.flatMap((p) => (p.units || []).filter((u) => !softDeleted.units.has(u.id)).map((u) => u.id))
        );

        for (const p of restorableProps) {
          for (const u of p.units || []) {
            if (softDeleted.units.has(u.id)) continue;
            const prevTenantId = savedMap.find((m) => m.unitId === u.id)?.tenantId || u.leases?.[0]?.tenantId || null;
            if (!prevTenantId) continue;

            const prevTenant = await prisma.tenant.findUnique({
              where: { id: prevTenantId },
              select: { id: true, unitId: true, status: true },
            }).catch(() => null);

            const movedElsewhere = Boolean(prevTenant && prevTenant.unitId && !ownerUnitIds.has(prevTenant.unitId));
            if (purgeConflicts && movedElsewhere) {
              const bareUnit = String(u.unitNumber || '').replace(/^unit\s+/i, '').trim();
              const unitVariants = Array.from(new Set([u.unitNumber, bareUnit, bareUnit ? `Unit ${bareUnit}` : ''].filter(Boolean)));
              await prisma.$transaction(async (tx) => {
                if (unitVariants.length > 0) {
                  await tx.invoice.deleteMany({ where: { propertyId: p.id, unitNumber: { in: unitVariants } } });
                  await tx.serviceRequest.deleteMany({ where: { propertyId: p.id, unitNumber: { in: unitVariants } } });
                }
                await tx.rentPayment.deleteMany({ where: { unitId: u.id } });
                await tx.lease.deleteMany({ where: { unitId: u.id } });
                await tx.unit.update({ where: { id: u.id }, data: { status: 'Vacant' as any } });
              }).catch(() => {});
            } else if (prevTenant && !prevTenant.unitId && prevTenant.status !== 'Inactive' && !softDeleted.tenants.has(prevTenant.id)) {
              await prisma.tenant.update({ where: { id: prevTenant.id }, data: { unitId: u.id } }).catch(() => {});
              await prisma.unit.update({ where: { id: u.id }, data: { status: 'Occupied' as any } }).catch(() => {});
            }
          }
        }
      } else if (entityType === 'ServiceRequest') {
        const existing = await prisma.serviceRequest.findUnique({ where: { id: entityId } }).catch(() => null);
        if (existing) {
          await prisma.serviceRequest.update({
            where: { id: entityId },
            data: { status: 'New' as any },
          }).catch(() => {});
        } else {
          await (prisma.serviceRequest.create as any)({
            data: {
              id: entityId,
              title: entityData.title || item.title || 'Service Request',
              description: entityData.description || item.subtitle || 'Restored service request',
              propertyId: entityData.propertyId || '',
              propertyName: entityData.propertyName || 'Property',
              unitNumber: entityData.unitNumber || '',
              tenantId: entityData.tenantId || null,
              tenantName: entityData.tenantName || 'Tenant',
              priority: entityData.priority || 'Normal',
              status: 'New',
              category: entityData.category || 'General',
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored service request in DB:', err);
          });
        }
      } else if (entityType === 'WorkOrder') {
        const existing = await prisma.workOrder.findUnique({ where: { id: entityId } }).catch(() => null);
        if (existing) {
          await prisma.workOrder.update({
            where: { id: entityId },
            data: { status: 'Open' as any },
          }).catch(() => {});
        } else {
          await (prisma.workOrder.create as any)({
            data: {
              id: entityId,
              propertyId: entityData.propertyId || '',
              title: entityData.title || item.title || 'Work Order',
              description: entityData.description || item.subtitle || 'Restored work order',
              vendorId: entityData.vendorId || null,
              priority: (entityData.priority || 'Normal') as any,
              status: 'Open' as any,
              companyId: item.companyId || companyId || null,
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored work order in DB:', err);
          });
        }
      } else if (entityType === 'Invoice') {
        const tenantId = entityData.tenantId || entityData.tenant?.id || null;
        const propertyId = entityData.propertyId || entityData.property?.id || '';
        const unitId = entityData.unitId || entityData.unit?.id || null;
        const unitNumber = String(entityData.unitNumber || '').trim();
        const softDeleted = await getSoftDeletedSets(item.companyId || companyId || undefined);

        const binConflicts = (await prisma.$queryRawUnsafe(
          `SELECT entityType, entityId, data FROM restore_bin WHERE entityId IN (?, ?, ?)`,
          tenantId || '__none__',
          propertyId || '__none__',
          unitId || '__none__'
        ).catch(() => [])) as any[];
        if (Array.isArray(binConflicts) && binConflicts.length > 0) {
          const hasInactiveTenant = binConflicts.some((b: any) => {
            if (String(b.entityType || '').toLowerCase() !== 'tenant') return false;
            try {
              const p = typeof b.data === 'string' ? JSON.parse(b.data) : b.data;
              return p?.archivedReason === 'inactive';
            } catch {
              return false;
            }
          });
          if (hasInactiveTenant) {
            throw new Error('This resident is currently Inactive. Please reactivate the resident from Inactive Tenants first.');
          }
          const types = Array.from(new Set(binConflicts.map((b: any) => b.entityType))).join(', ');
          throw new Error(`Cannot restore invoice while its linked ${types} is still in Restore Bin. Please restore that first.`);
        }

        if (isDeletedUnitRecord(softDeleted, propertyId, unitNumber) || (unitId && softDeleted.units.has(unitId))) {
          throw new Error('Cannot restore invoice while its linked Unit is still in Restore Bin. Please restore that first.');
        }

        if (tenantId) {
          const tenantRec = await prisma.tenant.findUnique({ where: { id: tenantId } }).catch(() => null);
          if (!tenantRec) {
            throw new Error('Cannot restore invoice because its linked Resident no longer exists.');
          }
          if (tenantRec.status === 'Inactive') {
            throw new Error('This resident is currently Inactive. Please reactivate the resident from Inactive Tenants first.');
          }
        }
        if (propertyId) {
          const propRec = await prisma.property.findUnique({ where: { id: propertyId } }).catch(() => null);
          if (!propRec) {
            throw new Error('Cannot restore invoice because its linked Property no longer exists.');
          }
          if (propRec.status === 'Deleted' || propRec.status === 'Inactive') {
            throw new Error('Cannot restore invoice while its linked Property or Owner is deleted. Please restore the Property/Owner first.');
          }
          if (propRec.ownerId && softDeleted.owners.has(propRec.ownerId)) {
            throw new Error('Cannot restore invoice while its linked Owner is in Restore Bin. Please restore the Owner first.');
          }
          if (unitNumber) {
            const cleanU = unitNumber.replace(/^unit\s+/i, '').trim();
            const unitRec = await prisma.unit.findFirst({
              where: { propertyId, unitNumber: { in: [unitNumber, cleanU, `Unit ${cleanU}`] } },
              select: { id: true },
            }).catch(() => null);
            if (!unitRec && softDeleted.units.size > 0 && isDeletedUnitRecord(softDeleted, propertyId, unitNumber)) {
              throw new Error('Cannot restore invoice while its linked Unit is still in Restore Bin. Please restore that first.');
            }
          }
        }

        const invAmount = Math.max(0, Number(entityData.amount) || 0);
        const invPaid = Math.max(0, Math.min(invAmount, Number(entityData.paidAmount) || 0));
        const invBalance =
          entityData.balance !== undefined && entityData.balance !== null && entityData.balance !== ''
            ? Math.max(0, Number(entityData.balance))
            : Math.max(0, Math.round((invAmount - invPaid) * 100) / 100);
        const restoredStatus =
          entityData.status ||
          (invBalance <= 0 && invAmount > 0 ? 'Paid' : invPaid > 0 ? 'Partially Paid' : 'Overdue');

        const existing = await prisma.invoice.findUnique({ where: { id: entityId } }).catch(() => null);
        if (existing) {
          await prisma.invoice.update({
            where: { id: entityId },
            data: {
              amount: invAmount,
              paidAmount: invPaid,
              balance: invBalance,
              status: restoredStatus as any,
            },
          }).catch(() => {});
        } else {
          await (prisma.invoice.create as any)({
            data: {
              id: entityId,
              tenantId,
              tenantName: entityData.tenantName || 'Tenant',
              propertyId,
              propertyName: entityData.propertyName || 'Property',
              unitNumber: entityData.unitNumber || '',
              dueDate: entityData.dueDate ? String(entityData.dueDate) : new Date().toISOString().split('T')[0],
              amount: invAmount,
              paidAmount: invPaid,
              balance: invBalance,
              status: restoredStatus,
              lineItems: typeof entityData.lineItems === 'string' ? entityData.lineItems : JSON.stringify(entityData.lineItems || []),
              notes: entityData.notes || null,
              companyId: item.companyId || companyId || null,
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored invoice in DB:', err);
          });
        }
      } else if (entityType === 'Vendor') {
        const existing = await prisma.vendor.findUnique({ where: { id: entityId } }).catch(() => null);
        if (existing) {
          await prisma.vendor.update({
            where: { id: entityId },
            data: { companyName: entityData.companyName || entityData.name || item.title || 'Vendor' },
          }).catch(() => {});
        } else {
          await (prisma.vendor.create as any)({
            data: {
              id: entityId,
              companyName: entityData.companyName || entityData.name || item.title || 'Vendor',
              contactName: entityData.contactName || '',
              email: entityData.email || `${entityId.substring(0, 8)}@vendor.com`,
              phone: entityData.phone || '',
              serviceType: entityData.serviceType || 'General',
              rating: Number(entityData.rating) || 5,
              companyId: item.companyId || companyId || null,
            },
          }).catch((err: any) => {
            console.error('Failed to recreate restored vendor in DB:', err);
          });
        }
      } else if (entityType === 'Payment' || entityType === 'RentPayment') {
        const targetCompanyId = item.companyId || companyId || entityData.companyId || null;
        const rawPay = entityData.rawPayment || {};
        const payAmount = Math.max(0, Number(entityData.amount ?? rawPay.amount ?? 0));
        const tenantId = entityData.tenantId || entityData.tenant?.id || rawPay.tenantId || null;
        const propertyId = entityData.propertyId || entityData.property?.id || rawPay.propertyId || null;
        let unitId = entityData.unitId || entityData.unit?.id || rawPay.unitId || null;
        let leaseId = entityData.leaseId || entityData.lease?.id || rawPay.leaseId || null;

        // Verify required parent records exist and are not themselves in restore_bin
        const [tenantRec, propRec] = await Promise.all([
          tenantId ? prisma.tenant.findUnique({ where: { id: tenantId } }).catch(() => null) : Promise.resolve(null),
          propertyId ? prisma.property.findUnique({ where: { id: propertyId } }).catch(() => null) : Promise.resolve(null),
        ]);

        if (!unitId && tenantRec?.unitId) {
          unitId = tenantRec.unitId;
        }
        if (!unitId && propertyId && (entityData.unitNumber || rawPay.unitNumber)) {
          const cleanU = String(entityData.unitNumber || rawPay.unitNumber).replace(/^unit\s+/i, '').trim();
          const matchedU = await prisma.unit.findFirst({
            where: { propertyId, unitNumber: { in: [String(entityData.unitNumber || rawPay.unitNumber), cleanU, `Unit ${cleanU}`] } },
            select: { id: true },
          }).catch(() => null);
          if (matchedU?.id) unitId = matchedU.id;
        }

        const [unitRec, binConflicts] = await Promise.all([
          unitId ? prisma.unit.findUnique({ where: { id: unitId } }).catch(() => null) : Promise.resolve(null),
          prisma.$queryRawUnsafe(
            `SELECT entityType, entityId, data FROM restore_bin WHERE entityId IN (?, ?, ?)`,
            tenantId || '__none__',
            propertyId || '__none__',
            unitId || '__none__'
          ).catch(() => []) as Promise<any[]>,
        ]);

        if (Array.isArray(binConflicts) && binConflicts.length > 0) {
          const hasInactiveTenant = binConflicts.some((b: any) => {
            if (String(b.entityType || '').toLowerCase() !== 'tenant') return false;
            try {
              const p = typeof b.data === 'string' ? JSON.parse(b.data) : b.data;
              return p?.archivedReason === 'inactive';
            } catch {
              return false;
            }
          });
          if (hasInactiveTenant) {
            throw new Error('This resident is currently Inactive. Please reactivate the resident from Inactive Tenants first.');
          }
          const types = Array.from(new Set(binConflicts.map((b: any) => b.entityType))).join(', ');
          throw new Error(`Cannot restore payment while its linked ${types} is still in Restore Bin. Please restore that first.`);
        }
        const softDeleted = await getSoftDeletedSets(targetCompanyId || undefined);
        const explicitUnitId = entityData.unitId || entityData.unit?.id || rawPay.unitId || null;
        const paymentUnitNum = String(entityData.unitNumber || rawPay.unitNumber || '').trim();

        if (!tenantRec) {
          throw new Error('Cannot restore payment because its linked Resident no longer exists.');
        }
        if (tenantRec.status === 'Inactive') {
          throw new Error('This resident is currently Inactive. Please reactivate the resident from Inactive Tenants first.');
        }
        if (!propRec) {
          throw new Error('Cannot restore payment because its linked Property no longer exists.');
        }
        if (propRec.status === 'Deleted' || propRec.status === 'Inactive') {
          throw new Error('Cannot restore payment while its linked Property or Owner is deleted. Please restore the Property/Owner first.');
        }
        if (propRec.ownerId && softDeleted.owners.has(propRec.ownerId)) {
          throw new Error('Cannot restore payment while its linked Owner is in Restore Bin. Please restore the Owner first.');
        }
        if (explicitUnitId && !unitRec) {
          throw new Error('Cannot restore payment because its linked Unit no longer exists.');
        }
        if (isDeletedUnitRecord(softDeleted, propRec.id, paymentUnitNum) || (unitId && softDeleted.units.has(unitId))) {
          throw new Error('Cannot restore payment while its linked Unit is still in Restore Bin. Please restore that first.');
        }

        if (!leaseId) {
          const fallbackLease = await prisma.lease.findFirst({
            where: {
              tenantId: tenantRec.id,
              ...(unitRec?.id ? { unitId: unitRec.id } : {}),
              ...(targetCompanyId ? { companyId: targetCompanyId } : {}),
            },
            orderBy: { startDate: 'desc' },
          }).catch(() => null);
          leaseId = fallbackLease?.id || null;
        }
        if (!leaseId) {
          throw new Error('Cannot restore payment because no lease record is linked to this unit/resident.');
        }

        const dueDateObj = entityData.dueDate && !isNaN(new Date(entityData.dueDate).getTime())
          ? new Date(entityData.dueDate)
          : (entityData.paidDate && !isNaN(new Date(entityData.paidDate).getTime()) ? new Date(entityData.paidDate) : new Date());
        const paidDateObj = entityData.paidDate && !isNaN(new Date(entityData.paidDate).getTime())
          ? new Date(entityData.paidDate)
          : dueDateObj;

        // Require related deleted invoice in Restore Bin to be restored before restoring this payment
        const linkedInvoiceId = entityData.invoiceId || rawPay.invoiceId || null;
        const payMonthCheck = dueDateObj.toISOString().slice(0, 7);
        const deletedInvoicesInBin = (await prisma
          .$queryRawUnsafe(
            `SELECT entityId, data FROM restore_bin WHERE LOWER(entityType) = 'invoice' ${targetCompanyId ? 'AND (companyId = ? OR companyId IS NULL)' : ''}`,
            ...(targetCompanyId ? [targetCompanyId] : [])
          )
          .catch(() => [])) as any[];
        const blockingDeletedInvoice = (deletedInvoicesInBin || []).find((row: any) => {
          if (linkedInvoiceId && String(row.entityId) === String(linkedInvoiceId)) return true;
          let invSnap: any = {};
          try {
            invSnap = typeof row.data === 'string' ? JSON.parse(row.data) : row.data || {};
          } catch {
            invSnap = {};
          }
          const invTId = invSnap.tenantId || invSnap.tenant?.id || null;
          if (!invTId || invTId !== tenantRec.id) return false;
          const invPropId = invSnap.propertyId || invSnap.property?.id || null;
          if (invPropId && invPropId !== propRec.id) return false;
          const invMonth = invSnap.dueDate ? String(invSnap.dueDate).slice(0, 7) : '';
          return Boolean(invMonth && invMonth === payMonthCheck);
        });
        if (blockingDeletedInvoice) {
          throw new AppError(
            'Cannot restore payment because its related Invoice is still in the Restore Bin. Please restore the Invoice first.',
            400
          );
        }

        await prisma.$transaction(async (tx: any) => {
          const existingPay = await tx.rentPayment.findUnique({ where: { id: entityId } }).catch(() => null);
          if (!existingPay) {
            await tx.rentPayment.create({
              data: {
                id: entityId,
                tenantId: tenantRec.id,
                propertyId: propRec.id,
                unitId: unitRec?.id || null,
                leaseId,
                amount: payAmount,
                dueDate: dueDateObj,
                paidDate: paidDateObj,
                status: entityData.status || 'Paid',
                paymentMethod: entityData.paymentMethod || 'Offline',
                referenceNumber: entityData.referenceNumber || entityData.receiptNumber || `RCP-RESTORED-${entityId.slice(0, 6).toUpperCase()}`,
                createdBy: entityData.createdBy || 'Manager',
                companyId: targetCompanyId,
              },
            });
          }

          // Re-apply payment amount onto matching invoice (same billing month prioritized)
          const payMonth = dueDateObj.toISOString().slice(0, 7);
          const rawInvoices = (
            await tx.invoice.findMany({
              where: {
                tenantId: tenantRec.id,
                status: { notIn: ['Draft', 'Void', 'Cancelled'] },
                ...(targetCompanyId ? { companyId: targetCompanyId } : {}),
              },
              orderBy: { dueDate: 'desc' },
            })
          ).filter((inv: any) => !softDeleted.invoices.has(inv.id));
          const orderedInvoices = [
            ...rawInvoices.filter((inv: any) => String(inv.dueDate || '').slice(0, 7) === payMonth),
            ...rawInvoices.filter((inv: any) => String(inv.dueDate || '').slice(0, 7) !== payMonth),
          ];

          let remainingToApply = payAmount;
          for (const inv of orderedInvoices) {
            if (remainingToApply <= 0) break;
            const invAmt = Math.max(0, Number(inv.amount || 0));
            const curPaid = Math.max(0, Number(inv.paidAmount || 0));
            const curBal = Math.max(0, Number(inv.balance ?? Math.max(0, invAmt - curPaid)));
            if (curBal <= 0) continue;

            const applyAmt = Math.min(remainingToApply, curBal);
            const newPaid = Math.min(invAmt, Math.round((curPaid + applyAmt) * 100) / 100);
            const newBal = Math.max(0, Math.round((invAmt - newPaid) * 100) / 100);
            const newStatus = newBal <= 0 ? 'Paid' : 'Partially Paid';

            await tx.invoice.update({
              where: { id: inv.id },
              data: {
                paidAmount: newPaid,
                balance: newBal,
                status: newStatus,
              },
            });
            remainingToApply = Math.max(0, Math.round((remainingToApply - applyAmt) * 100) / 100);
          }

          // Symmetrically re-increment CoA balances
          const checkingAccount = await tx.coAAccount.findFirst({
            where: targetCompanyId
              ? { companyId: targetCompanyId, OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
              : { OR: [{ accountCode: '1010' }, { type: 'Asset' }] },
          });
          if (checkingAccount) {
            await tx.coAAccount.update({
              where: { id: checkingAccount.id },
              data: { balance: { increment: payAmount } },
            });
          }
          const incomeAccount = await tx.coAAccount.findFirst({
            where: targetCompanyId
              ? { companyId: targetCompanyId, OR: [{ accountCode: '4010' }, { type: 'Revenue' }] }
              : { OR: [{ accountCode: '4010' }, { type: 'Revenue' }] },
          });
          if (incomeAccount) {
            await tx.coAAccount.update({
              where: { id: incomeAccount.id },
              data: { balance: { increment: payAmount } },
            });
          }
        }, { maxWait: 10000, timeout: 30000 });
      }

      await ensurePaymentAllocationsTable();
      // Remove from restore_bin
      await prisma.$executeRawUnsafe(`DELETE FROM restore_bin WHERE id = ? OR entityId = ?`, id, entityId);

      const normalizedType = String(entityType || '').toLowerCase();
      if (normalizedType === 'invoice' || normalizedType === 'payment' || normalizedType === 'rentpayment') {
        const affectedTenantId = entityData?.tenantId || entityData?.tenant?.id || entityData?.rawPayment?.tenantId || null;
        if (affectedTenantId && affectedTenantId !== 'default') {
          await reconcileTenantInvoices(String(affectedTenantId), prisma, {
            companyId: item.companyId || companyId || entityData?.companyId || null,
            skipIfNoPayments: normalizedType === 'invoice',
          });
        }
      }

      return sendSuccess({
        res,
        message: 'Item restored successfully',
        data: { id, entityType, entityId, restored: true },
      });
    } catch (error) {
      next(error);
    }
  }

  private async permanentlyEraseEntity(item: any) {
    const entityType = String(item?.entityType || '');
    const entityId = String(item?.entityId || '');
    if (!entityType || !entityId) return;

    let snapshot: any = {};
    try {
      snapshot = typeof item.data === 'string' ? JSON.parse(item.data) : item.data || {};
    } catch {
      snapshot = {};
    }

    await prisma.$transaction(
      async (tx) => {
        if (entityType === 'Property') {
          await purgePropertyPermanently(tx, entityId);
        } else if (entityType === 'Unit') {
          await purgeUnitPermanently(tx, entityId, snapshot);
        } else if (entityType === 'Tenant') {
          await purgeTenantPermanently(tx, entityId, snapshot);
        } else if (entityType === 'Lease') {
          await purgeLeasePermanently(tx, entityId);
        } else if (entityType === 'WorkOrder') {
          await tx.workOrder.deleteMany({ where: { id: entityId } }).catch(() => {});
        } else if (entityType === 'ServiceRequest') {
          await tx.serviceRequest.deleteMany({ where: { id: entityId } }).catch(() => {});
        } else if (entityType === 'Invoice') {
          await tx.invoice.deleteMany({ where: { id: entityId } }).catch(() => {});
        } else if (entityType === 'Payment' || entityType === 'RentPayment') {
          await tx.rentPayment.deleteMany({ where: { id: entityId } }).catch(() => {});
        } else if (entityType === 'Vendor') {
          await tx.vendor.deleteMany({ where: { id: entityId } }).catch(() => {});
        } else if (entityType === 'Owner') {
          await purgeOwnerPermanently(tx, entityId, snapshot);
        }
      },
      { maxWait: 10000, timeout: 30000 }
    );
  }

  async permanentDelete(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await RestoreBinController.ensureTable();
      const id = req.params.id as string;
      const companyId = req.user?.companyId;
      const userId = req.user?.userId;
      const userEmail = req.user?.email;
      const userRole = (req.user as any)?.roleName;

      let checkQuery = 'SELECT * FROM restore_bin WHERE id = ?';
      const checkParams: any[] = [id];

      if (companyId) {
        checkQuery += ' AND companyId = ?';
        checkParams.push(companyId);
      } else {
        checkQuery += ' AND companyId IS NULL';
      }

      const isSuperOrAdmin = userRole === 'Super Admin' || userRole === 'Admin' || userRole === 'Company Admin';
      if (!isSuperOrAdmin && (userId || userEmail)) {
        checkQuery += ' AND (deletedByUserId = ? OR deletedByEmail = ? OR deletedBy = ?)';
        checkParams.push(userId || '', userEmail || '', userEmail || '');
      }

      const items: any[] = await prisma.$queryRawUnsafe(checkQuery, ...checkParams);

      if (!items || items.length === 0) {
        throw new AppError('Item not found in Restore Bin', 404);
      }

      const item = items[0];
      const { entityType, entityId } = item;

      try {
        await this.permanentlyEraseEntity(item);
      } catch (err) {
        console.warn('Permanent delete from DB table encountered error, continuing:', err);
      }

      // Remove from restore_bin
      await prisma.$executeRawUnsafe(`DELETE FROM restore_bin WHERE id = ? OR entityId = ?`, id, entityId);

      return sendSuccess({
        res,
        message: 'Item permanently deleted',
        data: { id, entityType, entityId, permanentlyDeleted: true },
      });
    } catch (error) {
      next(error);
    }
  }

  async emptyBin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await RestoreBinController.ensureTable();
      const companyId = req.user?.companyId;
      const userId = req.user?.userId;
      const userEmail = req.user?.email;
      const userRole = (req.user as any)?.roleName;

      let whereSql = ' WHERE 1=1';
      const params: any[] = [];

      if (companyId) {
        whereSql += ' AND companyId = ?';
        params.push(companyId);
      } else {
        whereSql += ' AND companyId IS NULL';
      }

      const isSuperOrAdmin = userRole === 'Super Admin' || userRole === 'Admin' || userRole === 'Company Admin';
      if (!isSuperOrAdmin && (userId || userEmail)) {
        whereSql += ' AND (deletedByUserId = ? OR deletedByEmail = ? OR deletedBy = ?)';
        params.push(userId || '', userEmail || '', userEmail || '');
      }

      const itemsToErase = (await prisma.$queryRawUnsafe(`SELECT * FROM restore_bin${whereSql}`, ...params).catch(() => [])) as any[];
      for (const binItem of itemsToErase) {
        try {
          await this.permanentlyEraseEntity(binItem);
        } catch (err) {
          console.warn('EmptyBin permanent erase error ignored:', err);
        }
      }

      await prisma.$executeRawUnsafe(`DELETE FROM restore_bin${whereSql}`, ...params);

      return sendSuccess({
        res,
        message: 'Restore Bin emptied permanently',
        data: { success: true },
      });
    } catch (error) {
      next(error);
    }
  }
}

export const restoreBinController = new RestoreBinController();
