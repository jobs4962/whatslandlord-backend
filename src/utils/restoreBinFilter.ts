import { v4 as uuidv4 } from 'uuid';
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

let deletedBillingCyclesTableEnsured = false;

/**
 * Ensures the deleted_billing_cycles table exists without requiring manual Prisma migrations.
 * Must always be called OUTSIDE an active Prisma $transaction (MySQL commits implicitly on DDL).
 */
export async function ensureDeletedBillingCyclesTable(): Promise<void> {
  if (deletedBillingCyclesTableEnsured) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS deleted_billing_cycles (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        tenantId VARCHAR(191) NOT NULL,
        billingYearMonth VARCHAR(7) NOT NULL,
        companyId VARCHAR(191) NULL,
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        UNIQUE KEY uniq_dbc_tenant_month (tenantId, billingYearMonth),
        INDEX idx_dbc_tenant (tenantId),
        INDEX idx_dbc_company (companyId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    deletedBillingCyclesTableEnsured = true;
  } catch (err: any) {
    console.warn('[DeletedBillingCycles] Failed to ensure table:', err?.message || err);
  }
}

export function isRentInvoiceLineItems(lineItems: any): boolean {
  if (!lineItems) return false;
  const raw = typeof lineItems === 'string' ? lineItems : JSON.stringify(lineItems);
  return raw.toLowerCase().includes('rent');
}

export function extractBillingYearMonth(dueDate: any): string {
  if (!dueDate) return '';
  const str = String(dueDate).trim();
  if (/^\d{4}-\d{2}/.test(str)) return str.slice(0, 7);
  const dt = new Date(str);
  return isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 7);
}

/**
 * Records a permanently deleted rent invoice's tenantId + YYYY-MM cycle so auto-billing
 * never recreates an intentionally purged billing month.
 */
export async function recordDeletedBillingCycle(
  tenantId?: string | null,
  dueDate?: any,
  lineItems?: any,
  companyId?: string | null
): Promise<void> {
  if (!tenantId || tenantId === 'default' || !isRentInvoiceLineItems(lineItems)) return;
  const yearMonth = extractBillingYearMonth(dueDate);
  if (!yearMonth) return;

  await ensureDeletedBillingCyclesTable();
  try {
    await prisma.$executeRawUnsafe(
      `INSERT IGNORE INTO deleted_billing_cycles (id, tenantId, billingYearMonth, companyId)
       VALUES (?, ?, ?, ?)`,
      uuidv4(),
      String(tenantId),
      yearMonth,
      companyId ? String(companyId) : null
    );
  } catch (err: any) {
    console.warn('[DeletedBillingCycles] Failed to record deleted cycle:', err?.message || err);
  }
}

/**
 * Marks every billing month from `startDate` through `endDate` (NY calendar months, inclusive)
 * as suppressed for a reactivated tenant so inactive months + reactivation month never
 * generate retroactive rent invoices or late fees, while future months resume normally.
 */
export async function recordDeletedBillingCycleRange(
  tenantId?: string | null,
  startDate?: Date | string | null,
  endDate?: Date | string | null,
  companyId?: string | null
): Promise<void> {
  if (!tenantId || tenantId === 'default' || !startDate) return;

  const toNYYearMonth = (val: Date | string): string => {
    const dt = val instanceof Date ? val : new Date(val);
    if (isNaN(dt.getTime())) return '';
    return dt.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 7);
  };

  const startYM = toNYYearMonth(startDate);
  const endYM = toNYYearMonth(endDate || new Date());
  if (!startYM || !endYM) return;

  const [sY, sM] = startYM.split('-').map(Number);
  const [eY, eM] = endYM.split('-').map(Number);
  if (!sY || !sM || !eY || !eM) return;

  let y = sY;
  let m = sM;
  let count = 0;
  while ((y < eY || (y === eY && m <= eM)) && count < 120) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    await recordDeletedBillingCycle(tenantId, `${ym}-01`, 'Rent Charge', companyId);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    count += 1;
  }
}

/**
 * Removes any cycle suppression marker if an invoice is restored from Restore Bin.
 */
export async function removeDeletedBillingCycle(
  tenantId?: string | null,
  dueDate?: any
): Promise<void> {
  if (!tenantId) return;
  const yearMonth = extractBillingYearMonth(dueDate);
  if (!yearMonth) return;

  await ensureDeletedBillingCyclesTable();
  try {
    await prisma.$executeRawUnsafe(
      `DELETE FROM deleted_billing_cycles WHERE tenantId = ? AND billingYearMonth = ?`,
      String(tenantId),
      yearMonth
    );
  } catch {
    // ignore safely
  }
}

/**
 * Returns a map of tenantId -> Set<YYYY-MM> for rent invoices currently sitting in Restore Bin
 * or permanently deleted, so auto-billing skips both states without touching future months.
 */
export async function getSuppressedBillingMonthsMap(): Promise<Map<string, Set<string>>> {
  const map = new Map<string, Set<string>>();
  const addMonth = (tenantId: string | null | undefined, yearMonth: string) => {
    if (!tenantId || !yearMonth) return;
    let set = map.get(tenantId);
    if (!set) {
      set = new Set<string>();
      map.set(tenantId, set);
    }
    set.add(yearMonth);
  };

  await ensureDeletedBillingCyclesTable();
  try {
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT tenantId, billingYearMonth FROM deleted_billing_cycles`
    );
    for (const r of rows || []) {
      addMonth(String(r.tenantId || ''), String(r.billingYearMonth || ''));
    }
  } catch {
    // ignore safely
  }

  try {
    const binInvoices: any[] = await prisma.$queryRawUnsafe(
      `SELECT data FROM restore_bin WHERE entityType = 'Invoice'`
    );
    for (const row of binInvoices || []) {
      let parsed: any = {};
      try {
        parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data || {};
      } catch {
        parsed = {};
      }
      const tId = String(parsed.tenantId || parsed.tenant?.id || '');
      if (tId && isRentInvoiceLineItems(parsed.lineItems)) {
        addMonth(tId, extractBillingYearMonth(parsed.dueDate));
      }
    }
  } catch {
    // ignore safely
  }

  return map;
}
