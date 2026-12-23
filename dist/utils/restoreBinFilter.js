"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isDeletedUnitRecord = isDeletedUnitRecord;
exports.getSoftDeletedSets = getSoftDeletedSets;
exports.ensureDeletedBillingCyclesTable = ensureDeletedBillingCyclesTable;
exports.isRentInvoiceLineItems = isRentInvoiceLineItems;
exports.extractBillingYearMonth = extractBillingYearMonth;
exports.recordDeletedBillingCycle = recordDeletedBillingCycle;
exports.recordDeletedBillingCycleRange = recordDeletedBillingCycleRange;
exports.removeDeletedBillingCycle = removeDeletedBillingCycle;
exports.getSuppressedBillingMonthsMap = getSuppressedBillingMonthsMap;
const uuid_1 = require("uuid");
const database_1 = __importDefault(require("../config/database"));
const cleanUnitNum = (val) => String(val || '').replace(/^unit\s+/i, '').toLowerCase().trim();
function isDeletedUnitRecord(sets, propertyId, unitNumber) {
    if (!propertyId || !unitNumber || sets.deletedUnitKeys.size === 0)
        return false;
    const cleaned = cleanUnitNum(unitNumber);
    return Boolean(cleaned && sets.deletedUnitKeys.has(`${propertyId}::${cleaned}`));
}
/**
 * Fetches soft-deleted IDs from restore_bin and inactive/deleted property IDs
 * so maintenance list/dashboard queries exclude deleted records consistently.
 */
async function getSoftDeletedSets(companyId) {
    const sets = {
        properties: new Set(),
        units: new Set(),
        deletedUnitKeys: new Set(),
        tenants: new Set(),
        leases: new Set(),
        owners: new Set(),
        invoices: new Set(),
        payments: new Set(),
        workOrders: new Set(),
        serviceRequests: new Set(),
        inactiveProperties: new Set(),
    };
    try {
        const rows = await database_1.default.$queryRawUnsafe(`SELECT entityType, entityId FROM restore_bin ${companyId ? 'WHERE companyId = ? OR companyId IS NULL' : ''}`, ...(companyId ? [companyId] : []));
        for (const r of rows || []) {
            const type = String(r.entityType || '').toLowerCase().replace(/[\s_-]/g, '');
            const id = String(r.entityId || '');
            if (!id)
                continue;
            if (type === 'property')
                sets.properties.add(id);
            else if (type === 'unit')
                sets.units.add(id);
            else if (type === 'tenant')
                sets.tenants.add(id);
            else if (type === 'lease')
                sets.leases.add(id);
            else if (type === 'owner')
                sets.owners.add(id);
            else if (type === 'invoice')
                sets.invoices.add(id);
            else if (type === 'payment' || type === 'rentpayment')
                sets.payments.add(id);
            else if (type === 'workorder')
                sets.workOrders.add(id);
            else if (type === 'servicerequest')
                sets.serviceRequests.add(id);
        }
    }
    catch {
        // restore_bin table may not exist yet; ignore safely
    }
    try {
        if (sets.units.size > 0) {
            const deletedUnits = await database_1.default.unit.findMany({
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
    }
    catch {
        // ignore safely
    }
    try {
        const inactiveProps = await database_1.default.property.findMany({
            where: {
                ...(companyId ? { companyId } : {}),
                status: { in: ['Inactive', 'Deleted'] },
            },
            select: { id: true },
        });
        for (const p of inactiveProps) {
            sets.inactiveProperties.add(p.id);
        }
    }
    catch {
        // ignore safely
    }
    return sets;
}
let deletedBillingCyclesTableEnsured = false;
/**
 * Ensures the deleted_billing_cycles table exists without requiring manual Prisma migrations.
 * Must always be called OUTSIDE an active Prisma $transaction (MySQL commits implicitly on DDL).
 */
async function ensureDeletedBillingCyclesTable() {
    if (deletedBillingCyclesTableEnsured)
        return;
    try {
        await database_1.default.$executeRawUnsafe(`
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
    }
    catch (err) {
        console.warn('[DeletedBillingCycles] Failed to ensure table:', err?.message || err);
    }
}
function isRentInvoiceLineItems(lineItems) {
    if (!lineItems)
        return false;
    const raw = typeof lineItems === 'string' ? lineItems : JSON.stringify(lineItems);
    return raw.toLowerCase().includes('rent');
}
function extractBillingYearMonth(dueDate) {
    if (!dueDate)
        return '';
    const str = String(dueDate).trim();
    if (/^\d{4}-\d{2}/.test(str))
        return str.slice(0, 7);
    const dt = new Date(str);
    return isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 7);
}
/**
 * Records a permanently deleted rent invoice's tenantId + YYYY-MM cycle so auto-billing
 * never recreates an intentionally purged billing month.
 */
async function recordDeletedBillingCycle(tenantId, dueDate, lineItems, companyId) {
    if (!tenantId || tenantId === 'default' || !isRentInvoiceLineItems(lineItems))
        return;
    const yearMonth = extractBillingYearMonth(dueDate);
    if (!yearMonth)
        return;
    await ensureDeletedBillingCyclesTable();
    try {
        await database_1.default.$executeRawUnsafe(`INSERT IGNORE INTO deleted_billing_cycles (id, tenantId, billingYearMonth, companyId)
       VALUES (?, ?, ?, ?)`, (0, uuid_1.v4)(), String(tenantId), yearMonth, companyId ? String(companyId) : null);
    }
    catch (err) {
        console.warn('[DeletedBillingCycles] Failed to record deleted cycle:', err?.message || err);
    }
}
/**
 * Marks every billing month from `startDate` through `endDate` (NY calendar months, inclusive)
 * as suppressed for a reactivated tenant so inactive months + reactivation month never
 * generate retroactive rent invoices or late fees, while future months resume normally.
 */
async function recordDeletedBillingCycleRange(tenantId, startDate, endDate, companyId) {
    if (!tenantId || tenantId === 'default' || !startDate)
        return;
    const toNYYearMonth = (val) => {
        const dt = val instanceof Date ? val : new Date(val);
        if (isNaN(dt.getTime()))
            return '';
        return dt.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 7);
    };
    const startYM = toNYYearMonth(startDate);
    const endYM = toNYYearMonth(endDate || new Date());
    if (!startYM || !endYM)
        return;
    const [sY, sM] = startYM.split('-').map(Number);
    const [eY, eM] = endYM.split('-').map(Number);
    if (!sY || !sM || !eY || !eM)
        return;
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
async function removeDeletedBillingCycle(tenantId, dueDate) {
    if (!tenantId)
        return;
    const yearMonth = extractBillingYearMonth(dueDate);
    if (!yearMonth)
        return;
    await ensureDeletedBillingCyclesTable();
    try {
        await database_1.default.$executeRawUnsafe(`DELETE FROM deleted_billing_cycles WHERE tenantId = ? AND billingYearMonth = ?`, String(tenantId), yearMonth);
    }
    catch {
        // ignore safely
    }
}
/**
 * Returns a map of tenantId -> Set<YYYY-MM> for rent invoices currently sitting in Restore Bin
 * or permanently deleted, so auto-billing skips both states without touching future months.
 */
async function getSuppressedBillingMonthsMap() {
    const map = new Map();
    const addMonth = (tenantId, yearMonth) => {
        if (!tenantId || !yearMonth)
            return;
        let set = map.get(tenantId);
        if (!set) {
            set = new Set();
            map.set(tenantId, set);
        }
        set.add(yearMonth);
    };
    await ensureDeletedBillingCyclesTable();
    try {
        const rows = await database_1.default.$queryRawUnsafe(`SELECT tenantId, billingYearMonth FROM deleted_billing_cycles`);
        for (const r of rows || []) {
            addMonth(String(r.tenantId || ''), String(r.billingYearMonth || ''));
        }
    }
    catch {
        // ignore safely
    }
    try {
        const binInvoices = await database_1.default.$queryRawUnsafe(`SELECT data FROM restore_bin WHERE entityType = 'Invoice'`);
        for (const row of binInvoices || []) {
            let parsed = {};
            try {
                parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data || {};
            }
            catch {
                parsed = {};
            }
            const tId = String(parsed.tenantId || parsed.tenant?.id || '');
            if (tId && isRentInvoiceLineItems(parsed.lineItems)) {
                addMonth(tId, extractBillingYearMonth(parsed.dueDate));
            }
        }
    }
    catch {
        // ignore safely
    }
    return map;
}
