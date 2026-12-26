import prisma from '../config/database';
import { getValidUserId } from '../utils/auditHelper';
import { AppError } from '../utils/appError';
import { getSoftDeletedSets } from '../utils/restoreBinFilter';
import { generateAutoInvoicesForLease } from './billingAutomation.service';

export class LeaseService {
  async getAllLeases(companyId?: string) {
    if (!companyId) return [];
    const softDeleted = await getSoftDeletedSets(companyId);
    const filterActiveLeases = (leases: any[]) =>
      (leases || []).filter(
        (l) =>
          !softDeleted.leases.has(l.id) &&
          (!l.propertyId || (!softDeleted.properties.has(l.propertyId) && !softDeleted.inactiveProperties.has(l.propertyId))) &&
          (!l.unitId || !softDeleted.units.has(l.unitId)) &&
          (!l.tenantId || !softDeleted.tenants.has(l.tenantId)) &&
          l.unit?.status !== 'Deleted' &&
          l.tenant?.status !== 'Inactive'
      );

    try {
      const leases = await prisma.lease.findMany({
        where: {
          property: {
            status: { notIn: ['Inactive', 'Deleted'] },
            companyId,
          },
          companyId,
        },
        include: {
          tenant: true,
          property: true,
          unit: true,
        },
      });
      return filterActiveLeases(leases);
    } catch (err: any) {
      if (err?.message?.includes('Field') || err?.message?.includes('Inconsistent query result')) {
        const rawLeases = await prisma.lease.findMany({
          where: {
            property: {
              status: { notIn: ['Inactive', 'Deleted'] },
            },
            ...(companyId ? { companyId } : {}),
          },
        });
        const tenantIds = Array.from(new Set(rawLeases.map((l) => l.tenantId).filter(Boolean))) as string[];
        const propertyIds = Array.from(new Set(rawLeases.map((l) => l.propertyId).filter(Boolean))) as string[];
        const unitIds = Array.from(new Set(rawLeases.map((l) => l.unitId).filter(Boolean))) as string[];

        const [existingTenants, existingProperties, existingUnits] = await Promise.all([
          tenantIds.length ? prisma.tenant.findMany({ where: { id: { in: tenantIds } } }) : [],
          propertyIds.length ? prisma.property.findMany({ where: { id: { in: propertyIds } } }) : [],
          unitIds.length ? prisma.unit.findMany({ where: { id: { in: unitIds } } }) : [],
        ]);
        const tenantMap = new Map(existingTenants.map((t) => [t.id, t]));
        const propertyMap = new Map(existingProperties.map((p) => [p.id, p]));
        const unitMap = new Map(existingUnits.map((u) => [u.id, u]));
        const hydrated = rawLeases.map((l) => ({
          ...l,
          tenant: (l.tenantId && tenantMap.get(l.tenantId)) || null,
          property: (l.propertyId && propertyMap.get(l.propertyId)) || null,
          unit: (l.unitId && unitMap.get(l.unitId)) || null,
        }));
        return filterActiveLeases(hydrated);
      }
      throw err;
    }
  }

  async getLeaseById(id: string, companyId?: string) {
    const lease = await prisma.lease.findFirst({
      where: {
        id,
        ...(companyId
          ? {
              OR: [
                { companyId },
                { property: { companyId } },
              ],
            }
          : {}),
      },
      include: {
        tenant: true,
        property: true,
        unit: {
          include: {
            property: true,
          },
        },
        moveIn: {
          include: {
            inspections: {
              orderBy: { createdAt: 'desc' },
            },
          },
        },
      },
    });
    if (!lease) {
      throw new AppError('Lease not found.', 404, 'NOT_FOUND');
    }
    return lease;
  }

  async createLease(data: any) {
    const softDeleted = await getSoftDeletedSets(data.companyId);

    // 1-Unit-1-Tenant Guard: block duplicate Active/Pending_Move_In leases on the same unit or tenant
    if (data.unitId) {
      const unitLeases = await prisma.lease.findMany({
        where: {
          unitId: data.unitId,
          status: { in: ['Active', 'Pending_Move_In'] as any },
          ...(data.companyId ? { companyId: data.companyId } : {}),
        },
        select: { id: true, tenantId: true, status: true },
      });
      const conflictingUnitLease = unitLeases.find((l) => !softDeleted.leases.has(l.id));
      if (conflictingUnitLease) {
        throw new AppError(
          'This unit already has an active or pending lease. Terminate and complete Move-Out first.',
          400,
          'UNIT_ALREADY_LEASED'
        );
      }
    }

    if (data.tenantId) {
      const tenantLeases = await prisma.lease.findMany({
        where: {
          tenantId: data.tenantId,
          status: { in: ['Active', 'Pending_Move_In'] as any },
          ...(data.companyId ? { companyId: data.companyId } : {}),
        },
        select: { id: true, unitId: true, status: true },
      });
      const conflictingTenantLease = tenantLeases.find((l) => !softDeleted.leases.has(l.id));
      if (conflictingTenantLease) {
        throw new AppError(
          'This tenant already has an active or pending lease.',
          400,
          'TENANT_ALREADY_LEASED'
        );
      }
    }

    const createdLease = await prisma.$transaction(async (tx) => {
      const leaseStatus = data.status || 'Pending_Move_In';
      const moveInStatus = (leaseStatus === 'Active' || data.moveInStatus === 'COMPLETED') ? 'COMPLETED' : 'SCHEDULED';
      const completedDate = moveInStatus === 'COMPLETED' ? new Date() : null;

      // Safeguard: If new lease is Active, auto-end any previous active leases on this unit to avoid duplicates
      if (leaseStatus === 'Active' && data.unitId) {
        await tx.lease.updateMany({
          where: {
            unitId: data.unitId,
            status: 'Active',
          },
          data: {
            status: 'Ended',
          },
        });

        await tx.unit.update({
          where: { id: data.unitId },
          data: { status: 'Occupied' },
        }).catch(() => {});
      }

      const lease = await tx.lease.create({
        data: {
          tenantId: data.tenantId,
          propertyId: data.propertyId,
          unitId: data.unitId,
          startDate: new Date(data.startDate),
          endDate: new Date(data.endDate),
          rentAmount: Number(data.rentAmount),
          depositAmount: Number(data.depositAmount),
          status: leaseStatus,
          companyId: data.companyId,
        },
      });

      await tx.moveIn.create({
        data: {
          leaseId: lease.id,
          unitId: lease.unitId,
          scheduledDate: lease.startDate,
          status: moveInStatus,
          completedDate: completedDate,
          createdBy: data.createdBy || 'System',
          companyId: data.companyId,
        },
      });

      const validUserId = await getValidUserId(data.userId, tx);
      await tx.auditLog.create({
        data: {
          action: moveInStatus === 'COMPLETED' ? 'Active Lease Created & Move In Auto-Completed' : 'Lease Created & Move In Scheduled',
          userId: validUserId,
          module: 'Leasing',
          object: `Lease ${lease.id}`,
          ip: '127.0.0.1',
          status: 'Success',
        },
      });

      return lease;
    }, {
      maxWait: 10000,
      timeout: 30000,
    });

    if (createdLease?.status === 'Active' && createdLease?.id) {
      await generateAutoInvoicesForLease(createdLease.id);
    }

    return createdLease;
  }

  async updateLease(id: string, data: any, companyId?: string) {
    const lease = await prisma.lease.findFirst({
      where: { id, ...(companyId ? { companyId } : {}) },
    });
    if (!lease) throw new AppError('Lease not found.', 404, 'NOT_FOUND');

    return prisma.$transaction(async (tx) => {
      const updatedLease = await tx.lease.update({
        where: { id },
        data: {
          status: data.status,
          endDate: data.endDate ? new Date(data.endDate) : undefined,
        },
      });

      if (data.status === 'Terminated') {
        const existingMoveOut = await tx.moveOut.findFirst({
          where: { leaseId: id },
        });
        if (!existingMoveOut) {
          await tx.moveOut.create({
            data: {
              leaseId: id,
              unitId: lease.unitId,
              scheduledDate: new Date(),
              status: 'SCHEDULED',
              notes: 'Automatically scheduled via lease termination',
              createdBy: 'System',
              companyId: lease.companyId,
            },
          });
        }
      }

      return updatedLease;
    });
  }

  async deleteLease(id: string, companyId?: string) {
    let targetLease: any = null;
    if (companyId) {
      targetLease = await prisma.lease.findFirst({
        where: { id, companyId },
      });
      if (!targetLease) throw new AppError('Lease not found.', 404, 'NOT_FOUND');
    } else {
      targetLease = await prisma.lease.findUnique({ where: { id } });
      if (!targetLease) throw new AppError('Lease not found.', 404, 'NOT_FOUND');
    }

    // Only allow deleting Ended / Cancelled leases (after Terminate + Move-Out Complete)
    if (!['Ended', 'Cancelled'].includes(String(targetLease.status || ''))) {
      throw new AppError(
        'Only Ended or Cancelled leases can be deleted. Terminate the lease and complete Move-Out first.',
        400,
        'BAD_REQUEST'
      );
    }

    // Soft-delete only: keep lease & payments intact in DB until Permanent Delete from Restore Bin
    const existingBin = (await prisma.$queryRawUnsafe(
      `SELECT id FROM restore_bin WHERE entityType = 'Lease' AND entityId = ? LIMIT 1`,
      id
    ).catch(() => [])) as any[];
    if (!existingBin || existingBin.length === 0) {
      const binId = `bin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const now = new Date();
      await prisma.$executeRawUnsafe(
        `INSERT INTO restore_bin (id, entityType, entityId, title, subtitle, data, deletedBy, companyId, createdAt, deletedAt)
         VALUES (?, 'Lease', ?, ?, '', ?, 'System', ?, ?, ?)`,
        binId,
        id,
        `Lease #${id.substring(0, 8)}`,
        JSON.stringify(targetLease),
        targetLease.companyId || companyId || null,
        now,
        now
      ).catch(() => {});
    }
    return targetLease;
  }
}

export const leaseService = new LeaseService();
