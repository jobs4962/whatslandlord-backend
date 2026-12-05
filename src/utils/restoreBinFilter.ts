import prisma from '../config/database';

export interface SoftDeletedSets {
  properties: Set<string>;
  units: Set<string>;
  deletedUnitKeys: Set<string>;
  tenants: Set<string>;
  leases: Set<string>;
  owners: Set<string>;
  invoices: Set<string>;
  payments: Set<string>;
  workOrders: Set<string>;
  serviceRequests: Set<string>;
  inactiveProperties: Set<string>;
}

const cleanUnitNum = (val: any) =>
  String(val || '').replace(/^unit\s+/i, '').toLowerCase().trim();

export function isDeletedUnitRecord(
  sets: SoftDeletedSets,
  propertyId?: string | null,
  unitNumber?: string | null
): boolean {
  if (!propertyId || !unitNumber || sets.deletedUnitKeys.size === 0) return false;
  const cleaned = cleanUnitNum(unitNumber);
  return Boolean(cleaned && sets.deletedUnitKeys.has(`${propertyId}::${cleaned}`));
}

/**
 * Fetches soft-deleted IDs from restore_bin and inactive/deleted property IDs
 * so maintenance list/dashboard queries exclude deleted records consistently.
 */
export async function getSoftDeletedSets(companyId?: string): Promise<SoftDeletedSets> {
  const sets: SoftDeletedSets = {
    properties: new Set<string>(),
    units: new Set<string>(),
    deletedUnitKeys: new Set<string>(),
    tenants: new Set<string>(),
    leases: new Set<string>(),
    owners: new Set<string>(),
    invoices: new Set<string>(),
    payments: new Set<string>(),
    workOrders: new Set<string>(),
    serviceRequests: new Set<string>(),
    inactiveProperties: new Set<string>(),
  };

  try {
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT entityType, entityId FROM restore_bin ${companyId ? 'WHERE companyId = ? OR companyId IS NULL' : ''}`,
      ...(companyId ? [companyId] : [])
    );
    for (const r of rows || []) {
      const type = String(r.entityType || '').toLowerCase().replace(/[\s_-]/g, '');
      const id = String(r.entityId || '');
      if (!id) continue;
      if (type === 'property') sets.properties.add(id);
      else if (type === 'unit') sets.units.add(id);
      else if (type === 'tenant') sets.tenants.add(id);
      else if (type === 'lease') sets.leases.add(id);
      else if (type === 'owner') sets.owners.add(id);
      else if (type === 'invoice') sets.invoices.add(id);
      else if (type === 'payment' || type === 'rentpayment') sets.payments.add(id);
      else if (type === 'workorder') sets.workOrders.add(id);
      else if (type === 'servicerequest') sets.serviceRequests.add(id);
    }
  } catch {
    // restore_bin table may not exist yet; ignore safely
  }

  try {
    if (sets.units.size > 0) {
      const deletedUnits = await prisma.unit.findMany({
        where: { id: { in: Array.from(sets.units) } },
        select: { propertyId: true, unitNumber: true },
      });
      for (const u of deletedUnits) {
        const cleaned = cleanUnitNum(u.unitNumber);
        if (u.propertyId && cleaned) {
          sets.deletedUnitKeys.add(`${u.propertyId}::${cleaned}`);
        }
      }
    }
  } catch {
    // ignore safely
  }

  try {
    const inactiveProps = await prisma.property.findMany({
      where: {
        ...(companyId ? { companyId } : {}),
        status: { in: ['Inactive', 'Deleted'] as any },
      },
      select: { id: true },
    });
    for (const p of inactiveProps) {
      sets.inactiveProperties.add(p.id);
    }
  } catch {
    // ignore safely
  }

  return sets;
}
