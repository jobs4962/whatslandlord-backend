import { Response, NextFunction } from 'express';
import prisma from '../config/database.js';
import { sendSuccess } from '../utils/apiResponse.js';
import { AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { AppError } from '../utils/appError.js';
import bcrypt from 'bcrypt';
import cloudinary from '../config/cloudinary.js';
import { getManagerCompanyId } from '../utils/companyHelper.js';
import { ensureRole } from '../utils/roleHelper.js';
import { emailService } from '../services/email.service';
import { smsService } from '../services/sms.service';
import { recordSmsConsent } from '../utils/smsConsentHelper';
import { getSoftDeletedSets, isDeletedUnitRecord } from '../utils/restoreBinFilter.js';
import { purgeTenantPermanently } from '../utils/permanentDeleteHelper.js';

export class TenantController {
  async getAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      if (!companyId && req.user?.roleName !== 'SuperAdmin' && (req.user as any)?.role !== 'SuperAdmin') {
        return sendSuccess({ res, data: [] });
      }

      const softDeleted = await getSoftDeletedSets(companyId);

      const rawTenants = await prisma.tenant.findMany({
        where: {
          ...(companyId ? { companyId } : {}),
          status: { not: 'Inactive' },
        },
        include: {
          unit: {
            include: {
              property: true,
            },
          },
          screeningReports: true,
          invoices: true,
          leases: {
            where: { status: 'Active' },
            select: { id: true, unitId: true, propertyId: true, status: true },
          },
        },
      });

      const calcBalanceDue = (invs: any[]) =>
        Number(
          invs
            .reduce((sum: number, inv: any) => {
              const st = String(inv?.status || '').toLowerCase().trim();
              if (['paid', 'fully paid', 'fullypaid', 'cancelled', 'void', 'draft'].includes(st)) {
                return sum;
              }
              const bal =
                inv.balance !== null && inv.balance !== undefined
                  ? Number(inv.balance)
                  : Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
              return sum + Math.max(0, bal);
            }, 0)
            .toFixed(2)
        );

      const tenants = rawTenants
        .filter((t: any) => !softDeleted.tenants.has(t.id))
        .map((t: any) => {
          const propId = t.unit?.propertyId || t.unit?.property?.id || null;
          const propStatus = String(t.unit?.property?.status || '');
          const isPropInvalid =
            (propId && (softDeleted.properties.has(propId) || softDeleted.inactiveProperties.has(propId))) ||
            propStatus === 'Deleted' ||
            propStatus === 'Inactive';
          const isUnitInvalid =
            !t.unitId ||
            !t.unit ||
            softDeleted.units.has(t.unitId) ||
            String(t.unit?.status || '') === 'Deleted' ||
            isDeletedUnitRecord(softDeleted, propId, t.unit?.unitNumber) ||
            Boolean(isPropInvalid);

          const activeLeases = (t.leases || []).filter(
            (l: any) =>
              l.status === 'Active' &&
              !softDeleted.leases.has(l.id) &&
              (!l.propertyId || (!softDeleted.properties.has(l.propertyId) && !softDeleted.inactiveProperties.has(l.propertyId))) &&
              (!l.unitId || !softDeleted.units.has(l.unitId))
          );
          const hasActiveUnit = Boolean(!isUnitInvalid);
          const hasActiveLease = activeLeases.length > 0;
          const canCreateInvoice = Boolean(
            String(t.status || '') === 'Active' && hasActiveUnit && hasActiveLease
          );

          const filteredInvoices = (t.invoices || []).filter((inv: any) => {
            if (softDeleted.invoices.has(inv.id)) return false;
            if (inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId))) return false;
            if (isDeletedUnitRecord(softDeleted, inv.propertyId, inv.unitNumber)) return false;
            return true;
          });
          return {
            ...t,
            unitId: isUnitInvalid ? null : t.unitId,
            unit: isUnitInvalid ? null : t.unit,
            leases: activeLeases,
            hasActiveLease,
            canCreateInvoice,
            invoices: filteredInvoices,
            balanceDue: calcBalanceDue(filteredInvoices),
          };
        });

      return sendSuccess({ res, data: tenants });
    } catch (error) {
      next(error);
    }
  }

  async create(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const {
        firstName,
        lastName,
        email,
        phone,
        unitId,
        status,
        password,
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
        preferredName,
        altPhone,
        moveInDate,
        invoiceStartDate,
        gender,
        previousBalance,
        openingBalance,
      } = req.body;
      const companyId = await getManagerCompanyId(req, req.body.companyId || req.user?.companyId);
      const file = req.file;

      let imageUrl = null;
      if (file) {
        try {
          imageUrl = await new Promise<string>((resolve, reject) => {
            const uploadStream = cloudinary.uploader.upload_stream(
              { folder: 'talent' },
              (error, result) => {
                if (error) return reject(error);
                resolve(result?.secure_url || '');
              }
            );
            uploadStream.end(file.buffer);
          });
        } catch (err) {
          console.error('Cloudinary tenant photo upload failed:', err);
        }
      }

      if (email) {
        const normEmail = email.trim().toLowerCase();
        const existingTenant = await prisma.tenant.findFirst({ where: { email: normEmail } });
        if (existingTenant) {
          const updatedTenant = await (prisma.tenant.update as any)({
            where: { id: existingTenant.id },
            data: {
              unitId: unitId || existingTenant.unitId,
              firstName: firstName || existingTenant.firstName,
              lastName: lastName || existingTenant.lastName,
              phone: phone || existingTenant.phone,
              status: 'Active',
              dob: dob || existingTenant.dob,
              nationality: nationality || existingTenant.nationality,
              idType: idType || existingTenant.idType,
              idNumber: idNumber || existingTenant.idNumber,
              emergencyName: emergencyName || existingTenant.emergencyName,
              emergencyRelationship: emergencyRelationship || existingTenant.emergencyRelationship,
              emergencyPhone: emergencyPhone || existingTenant.emergencyPhone,
              employer: employer || existingTenant.employer,
              position: position || existingTenant.position,
              monthlyIncome: monthlyIncome ? Number(monthlyIncome) : existingTenant.monthlyIncome,
              employmentStatus: employmentStatus || existingTenant.employmentStatus,
              currentAddress: currentAddress || existingTenant.currentAddress,
              preferredName: preferredName || (existingTenant as any).preferredName,
              altPhone: altPhone || (existingTenant as any).altPhone,
              moveInDate: moveInDate || (existingTenant as any).moveInDate,
              invoiceStartDate: invoiceStartDate || (existingTenant as any).invoiceStartDate,
              gender: gender || (existingTenant as any).gender,
              previousBalance: previousBalance !== undefined ? (previousBalance ? Number(previousBalance) : 0) : (existingTenant as any).previousBalance,
              openingBalance: openingBalance !== undefined ? (openingBalance ? Number(openingBalance) : 0) : (existingTenant as any).openingBalance,
            },
          });
          return sendSuccess({ res, statusCode: 200, data: updatedTenant });
        }

        const existingUser = await prisma.user.findFirst({ where: { email: normEmail } });
        if (existingUser) {
          const activeCompany = await prisma.company.findFirst({ where: { email: normEmail } });
          const activeOwner = await prisma.owner.findFirst({ where: { email: normEmail } });
          if (activeCompany || activeOwner) {
            throw new AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL');
          } else {
            // Remove orphaned user record to allow fresh tenant creation
            await prisma.user.deleteMany({ where: { email: normEmail } });
          }
        }
      }

      if (unitId && companyId) {
        const unit = await prisma.unit.findFirst({
          where: { id: unitId, property: { companyId } },
        });
        if (!unit) {
          throw new AppError('Unit not found.', 404, 'NOT_FOUND');
        }
      }

      const tenant = await (prisma.tenant.create as any)({
        data: {
          firstName,
          lastName,
          email,
          phone,
          unitId,
          status: status || 'Pending',
          imageUrl,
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
          preferredName: preferredName || null,
          altPhone: altPhone || null,
          moveInDate: moveInDate || null,
          invoiceStartDate: invoiceStartDate || null,
          gender: gender || null,
          previousBalance: previousBalance !== undefined && previousBalance !== '' ? Number(previousBalance) : 0,
          openingBalance: openingBalance !== undefined && openingBalance !== '' ? Number(openingBalance) : (previousBalance !== undefined && previousBalance !== '' ? Number(previousBalance) : 0),
        },
      });

      if (password) {
        const role = await ensureRole('Tenant');
        const passwordHash = await bcrypt.hash(password, 12);
        await prisma.user.create({
          data: {
            email,
            passwordHash,
            firstName: firstName || 'Tenant',
            lastName: lastName || 'User',
            phone: phone || null,
            roleId: role.id,
            companyId,
          },
        });
      }

      const smsOptInFlag =
        req.body?.smsOptIn === true ||
        req.body?.smsOptIn === 'true' ||
        req.body?.smsOptIn === 1 ||
        req.body?.smsOptIn === '1';

      if (companyId && tenant?.id) {
        await recordSmsConsent({
          tenantId: tenant.id,
          companyId,
          phoneNumber: tenant.phone || phone || null,
          optedIn: smsOptInFlag,
          consentSource: req.body?.consentSource || 'manager_add_tenant',
        }).catch((err) => {
          console.error('[Tenant SMS Consent Record] Error:', err);
        });
      }

      if (companyId && email) {
        emailService.sendTenantWelcomeEmail(companyId, tenant, password).catch((err) => {
          console.error('[Tenant Registration Email Trigger] Error:', err);
        });
      }
      if (companyId && tenant?.phone && smsOptInFlag) {
        smsService.sendTenantWelcomeSms(companyId, tenant, password).catch((err) => {
          console.error('[Tenant Registration SMS Trigger] Error:', err);
        });
      }

      return sendSuccess({ res, statusCode: 201, data: tenant });
    } catch (error: any) {
      if (error?.code === 'P2002' || error?.message?.includes('Unique constraint')) {
        return next(new AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL'));
      }
      next(error);
    }
  }

  async getById(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const tenant = await prisma.tenant.findFirst({
        where: companyId ? { id: req.params.id as string, companyId } : { id: req.params.id as string },
        include: {
          unit: {
            include: {
              property: true,
            },
          },
          leases: true,
          invoices: true,
        },
      });
      if (!tenant) throw new AppError('Tenant not found.', 404, 'NOT_FOUND');

      const softDeleted = await getSoftDeletedSets(companyId);
      const isUnitDeleted = Boolean(
        (tenant.unitId && softDeleted.units.has(tenant.unitId)) ||
        (tenant.unit?.propertyId && (softDeleted.properties.has(tenant.unit.propertyId) || softDeleted.inactiveProperties.has(tenant.unit.propertyId)))
      );
      const filteredInvoices = ((tenant as any).invoices || []).filter((inv: any) => {
        if (softDeleted.invoices.has(inv.id)) return false;
        if (inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId))) return false;
        if (isDeletedUnitRecord(softDeleted, inv.propertyId, inv.unitNumber)) return false;
        return true;
      });
      const filteredLeases = ((tenant as any).leases || []).filter(
        (l: any) =>
          !(l.unitId && softDeleted.units.has(l.unitId)) &&
          !(l.propertyId && (softDeleted.properties.has(l.propertyId) || softDeleted.inactiveProperties.has(l.propertyId)))
      );

      const balanceDue = Number(
        filteredInvoices
          .reduce((sum: number, inv: any) => {
            const st = String(inv?.status || '').toLowerCase().trim();
            if (['paid', 'fully paid', 'fullypaid', 'cancelled', 'void', 'draft'].includes(st)) {
              return sum;
            }
            const bal =
              inv.balance !== null && inv.balance !== undefined
                ? Number(inv.balance)
                : Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
            return sum + Math.max(0, bal);
          }, 0)
          .toFixed(2)
      );

      return sendSuccess({
        res,
        data: {
          ...tenant,
          unitId: isUnitDeleted ? null : tenant.unitId,
          unit: isUnitDeleted ? null : tenant.unit,
          invoices: filteredInvoices,
          leases: filteredLeases,
          balanceDue,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async update(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const {
        firstName,
        lastName,
        email,
        phone,
        unitId,
        status,
        password,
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
        preferredName,
        altPhone,
        moveInDate,
        invoiceStartDate,
        gender,
        previousBalance,
        openingBalance,
      } = req.body;
      const companyId = req.user?.companyId;
      const id = req.params.id as string;
      const file = req.file;

      const oldTenant = await prisma.tenant.findFirst({
        where: companyId ? { id, companyId } : { id },
      });
      if (!oldTenant) throw new AppError('Tenant not found.', 404, 'NOT_FOUND');

      if (unitId && companyId) {
        const unit = await prisma.unit.findFirst({
          where: { id: unitId, property: { companyId } },
        });
        if (!unit) {
          throw new AppError('Unit not found.', 404, 'NOT_FOUND');
        }
      }

      let imageUrl = oldTenant.imageUrl;
      if (file) {
        try {
          imageUrl = await new Promise<string>((resolve, reject) => {
            const uploadStream = cloudinary.uploader.upload_stream(
              { folder: 'talent' },
              (error, result) => {
                if (error) return reject(error);
                resolve(result?.secure_url || '');
              }
            );
            uploadStream.end(file.buffer);
          });
        } catch (err) {
          console.error('Cloudinary tenant photo upload failed:', err);
        }
      }

      const tenant = await (prisma.tenant.update as any)({
        where: { id },
        data: {
          firstName,
          lastName,
          email,
          phone,
          unitId,
          status,
          imageUrl,
          dob: dob !== undefined ? dob : undefined,
          nationality: nationality !== undefined ? nationality : undefined,
          idType: idType !== undefined ? idType : undefined,
          idNumber: idNumber !== undefined ? idNumber : undefined,
          emergencyName: emergencyName !== undefined ? emergencyName : undefined,
          emergencyRelationship: emergencyRelationship !== undefined ? emergencyRelationship : undefined,
          emergencyPhone: emergencyPhone !== undefined ? emergencyPhone : undefined,
          employer: employer !== undefined ? employer : undefined,
          position: position !== undefined ? position : undefined,
          monthlyIncome: monthlyIncome !== undefined ? (monthlyIncome ? Number(monthlyIncome) : null) : undefined,
          employmentStatus: employmentStatus !== undefined ? employmentStatus : undefined,
          currentAddress: currentAddress !== undefined ? currentAddress : undefined,
          preferredName: preferredName !== undefined ? preferredName : undefined,
          altPhone: altPhone !== undefined ? altPhone : undefined,
          moveInDate: moveInDate !== undefined ? moveInDate : undefined,
          invoiceStartDate: invoiceStartDate !== undefined ? invoiceStartDate : undefined,
          gender: gender !== undefined ? gender : undefined,
          previousBalance: previousBalance !== undefined && previousBalance !== '' ? Number(previousBalance) : undefined,
          openingBalance: openingBalance !== undefined && openingBalance !== '' ? Number(openingBalance) : undefined,
        },
      });

      if (password) {
        const passwordHash = await bcrypt.hash(password, 12);
        const existingUser = await prisma.user.findFirst({
          where: { email: oldTenant.email },
        });

        if (existingUser) {
          await prisma.user.update({
            where: { id: existingUser.id },
            data: {
              email,
              passwordHash,
              firstName: firstName || undefined,
              lastName: lastName || undefined,
              phone,
            },
          });
        } else {
          const role = await ensureRole('Tenant');
          await prisma.user.create({
            data: {
              email,
              passwordHash,
              firstName: firstName || 'Tenant',
              lastName: lastName || 'User',
              phone: phone || null,
              roleId: role.id,
              companyId,
            },
          });
        }
      }

      return sendSuccess({ res, data: tenant });
    } catch (error: any) {
      if (error?.code === 'P2002' || error?.message?.includes('Unique constraint')) {
        return next(new AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL'));
      }
      next(error);
    }
  }

  async delete(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const id = req.params.id as string;

      const tenant = await prisma.tenant.findUnique({
        where: { id },
      });
      if (!tenant) throw new AppError('Tenant not found.', 404, 'NOT_FOUND');

      if (companyId && tenant.companyId !== companyId) {
        throw new AppError('Tenant not found.', 404, 'NOT_FOUND');
      }

      await prisma.$transaction(async (tx) => {
        await purgeTenantPermanently(tx, id, tenant);
      });

      return sendSuccess({ res, data: { success: true } });
    } catch (error) {
      next(error);
    }
  }
}

export const tenantController = new TenantController();
