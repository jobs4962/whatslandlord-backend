"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensurePaymentAllocationsTable = ensurePaymentAllocationsTable;
exports.getAllocationsForPayments = getAllocationsForPayments;
exports.savePaymentAllocations = savePaymentAllocations;
exports.deleteAllocationsForPayment = deleteAllocationsForPayment;
exports.deleteAllocationsForInvoice = deleteAllocationsForInvoice;
exports.syncEditedPaymentAllocations = syncEditedPaymentAllocations;
exports.buildResolvedAllocations = buildResolvedAllocations;
exports.reconcileTenantInvoices = reconcileTenantInvoices;
exports.reconcileAllTenantsWithPayments = reconcileAllTenantsWithPayments;
const uuid_1 = require("uuid");
const database_1 = __importDefault(require("../config/database"));
const restoreBinFilter_1 = require("../utils/restoreBinFilter");
const VALID_SETTLED_PAYMENT_STATUSES = ['Paid', 'PartiallyPaid'];
const IGNORED_INVOICE_STATUSES = ['Void', 'Cancelled'];
const roundCurrency = (val) => Math.round((Number(val) || 0) * 100) / 100;
function getNyTodayDateStr() {
    try {
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/New_York',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).format(new Date());
    }
    catch {
        return new Date().toISOString().split('T')[0];
    }
}
function getYearMonth(value) {
    if (!value)
        return '';
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^\d{4}-\d{2}/.test(trimmed))
            return trimmed.slice(0, 7);
        const parsed = new Date(trimmed);
        return isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 7);
    }
    const dt = value instanceof Date ? value : new Date(value);
    return isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 7);
}
let allocationsTableEnsured = false;
/**
 * Ensures the payment_allocations table exists on MySQL without requiring manual Prisma migrations.
 * Must always be called OUTSIDE an active Prisma $transaction (MySQL commits implicitly on DDL).
 */
async function ensurePaymentAllocationsTable() {
    if (allocationsTableEnsured)
        return;
    try {
        await database_1.default.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS payment_allocations (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        paymentId VARCHAR(191) NOT NULL,
        invoiceId VARCHAR(191) NOT NULL,
        tenantId VARCHAR(191) NULL,
        companyId VARCHAR(191) NULL,
        allocatedAmount DOUBLE NOT NULL DEFAULT 0,
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        UNIQUE KEY uniq_pa_payment_invoice (paymentId, invoiceId),
        INDEX idx_pa_payment (paymentId),
        INDEX idx_pa_invoice (invoiceId),
        INDEX idx_pa_tenant (tenantId),
        INDEX idx_pa_company (companyId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
        allocationsTableEnsured = true;
    }
    catch (err) {
        console.warn('[PaymentAllocations] Failed to ensure table:', err?.message || err);
    }
}
async function getAllocationsForPayments(paymentIds, client = database_1.default) {
    const map = new Map();
    if (!paymentIds || paymentIds.length === 0)
        return map;
    try {
        const placeholders = paymentIds.map(() => '?').join(',');
        const rows = await client.$queryRawUnsafe(`SELECT id, paymentId, invoiceId, tenantId, companyId, allocatedAmount
       FROM payment_allocations
       WHERE paymentId IN (${placeholders})`, ...paymentIds);
        for (const r of rows || []) {
            const pid = String(r.paymentId || '');
            if (!pid)
                continue;
            const list = map.get(pid) || [];
            list.push({
                id: String(r.id),
                paymentId: pid,
                invoiceId: String(r.invoiceId),
                tenantId: r.tenantId ? String(r.tenantId) : null,
                companyId: r.companyId ? String(r.companyId) : null,
                allocatedAmount: roundCurrency(Number(r.allocatedAmount || 0)),
            });
            map.set(pid, list);
        }
    }
    catch {
        // Table may not exist on older environments; fall back gracefully
    }
    return map;
}
async function savePaymentAllocations(client, paymentId, tenantId, companyId, allocations) {
    try {
        await client.$executeRawUnsafe(`DELETE FROM payment_allocations WHERE paymentId = ?`, paymentId);
        for (const alloc of allocations) {
            const amt = roundCurrency(alloc.allocatedAmount);
            if (!alloc.invoiceId || amt <= 0)
                continue;
            await client.$executeRawUnsafe(`INSERT INTO payment_allocations (id, paymentId, invoiceId, tenantId, companyId, allocatedAmount)
         VALUES (?, ?, ?, ?, ?, ?)`, (0, uuid_1.v4)(), paymentId, alloc.invoiceId, tenantId || null, companyId || null, amt);
        }
    }
    catch (err) {
        console.warn('[PaymentAllocations] Failed to save allocations:', err?.message || err);
    }
}
async function deleteAllocationsForPayment(client, paymentId) {
    try {
        await client.$executeRawUnsafe(`DELETE FROM payment_allocations WHERE paymentId = ?`, paymentId);
    }
    catch {
        // ignore safely
    }
}
async function deleteAllocationsForInvoice(client, invoiceId) {
    try {
        await client.$executeRawUnsafe(`DELETE FROM payment_allocations WHERE invoiceId = ?`, invoiceId);
    }
    catch {
        // ignore safely
    }
}
/**
 * Re-adjusts existing explicit allocations for a payment when its amount is edited without explicit new splits.
 */
async function syncEditedPaymentAllocations(client, paymentId, tenantId, companyId, newPaymentAmount, explicitAllocations) {
    const existingMap = await getAllocationsForPayments([paymentId], client);
    const existing = existingMap.get(paymentId) || [];
    if (Array.isArray(explicitAllocations) && explicitAllocations.length > 0) {
        const resolved = await buildResolvedAllocations(client, tenantId, companyId, newPaymentAmount, explicitAllocations);
        await savePaymentAllocations(client, paymentId, tenantId, companyId, resolved);
        return;
    }
    if (existing.length === 0)
        return;
    const targetInvoices = await client.invoice.findMany({
        where: {
            id: { in: existing.map((a) => a.invoiceId) },
            tenantId,
            status: { notIn: IGNORED_INVOICE_STATUSES },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
    });
    if (targetInvoices.length === 0)
        return;
    let remaining = roundCurrency(Math.max(0, newPaymentAmount));
    const nextAllocs = [];
    for (const inv of targetInvoices) {
        if (remaining <= 0.005)
            break;
        const invMax = roundCurrency(Math.max(0, Number(inv.amount || 0)));
        const apply = roundCurrency(Math.min(remaining, invMax));
        if (apply > 0) {
            nextAllocs.push({ invoiceId: inv.id, allocatedAmount: apply });
            remaining = roundCurrency(remaining - apply);
        }
    }
    await savePaymentAllocations(client, paymentId, tenantId, companyId, nextAllocs);
}
/**
 * Validates and splits a payment amount across selected invoices in chronological dueDate order
 * (respecting explicit per-invoice amounts when provided).
 */
async function buildResolvedAllocations(client, tenantId, companyId, paymentAmount, requested) {
    const cleanIds = Array.from(new Set(requested.map((r) => String(r.invoiceId)).filter(Boolean)));
    if (cleanIds.length === 0)
        return [];
    const invoices = await client.invoice.findMany({
        where: {
            id: { in: cleanIds },
            tenantId,
            ...(companyId ? { companyId } : {}),
            status: { notIn: IGNORED_INVOICE_STATUSES },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
    });
    if (invoices.length === 0)
        return [];
    const amountByRequestedId = new Map();
    for (const reqItem of requested) {
        if (reqItem.amount !== undefined && Number(reqItem.amount) > 0) {
            amountByRequestedId.set(String(reqItem.invoiceId), roundCurrency(Number(reqItem.amount)));
        }
    }
    let remaining = roundCurrency(Math.max(0, paymentAmount));
    const resolved = [];
    for (const inv of invoices) {
        if (remaining <= 0.005)
            break;
        const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
        const invPaid = roundCurrency(Math.max(0, Number(inv.paidAmount || 0)));
        const invBal = inv.balance !== undefined && inv.balance !== null
            ? roundCurrency(Math.max(0, Number(inv.balance)))
            : roundCurrency(Math.max(0, invAmount - invPaid));
        const cap = invBal > 0 ? invBal : invAmount;
        const desired = amountByRequestedId.get(inv.id);
        const alloc = desired !== undefined ? Math.min(desired, cap, remaining) : Math.min(cap, remaining);
        const roundedAlloc = roundCurrency(alloc);
        if (roundedAlloc > 0) {
            resolved.push({ invoiceId: inv.id, allocatedAmount: roundedAlloc });
            remaining = roundCurrency(remaining - roundedAlloc);
        }
    }
    return resolved;
}
/**
 * Reconciles all active invoices for a tenant cleanly:
 * 1) Explicit allocations from payment_allocations first
 * 2) Unallocated settled payments matched to same billing month (YYYY-MM)
 * 3) Any leftover settled payment credit applied FIFO (dueDate ASC)
 */
async function reconcileTenantInvoices(tenantId, client = database_1.default, options) {
    if (!tenantId || tenantId === 'default')
        return;
    const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(options?.companyId || undefined);
    const rawInvoices = await client.invoice.findMany({
        where: {
            tenantId,
            ...(options?.companyId ? { companyId: options.companyId } : {}),
            status: { notIn: IGNORED_INVOICE_STATUSES },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
    });
    const invoices = rawInvoices.filter((inv) => !softDeleted.invoices.has(inv.id));
    if (invoices.length === 0)
        return;
    const rawPayments = await client.rentPayment.findMany({
        where: {
            tenantId,
            ...(options?.companyId ? { companyId: options.companyId } : {}),
            status: { in: VALID_SETTLED_PAYMENT_STATUSES },
        },
        orderBy: [{ dueDate: 'asc' }, { paidDate: 'asc' }],
    });
    const payments = rawPayments.filter((p) => !softDeleted.payments.has(p.id));
    if (options?.skipIfNoPayments && payments.length === 0) {
        return;
    }
    const invoiceById = new Map(invoices.map((inv) => [inv.id, inv]));
    const paidByInvoice = new Map();
    for (const inv of invoices) {
        paidByInvoice.set(inv.id, 0);
    }
    const allocationsMap = await getAllocationsForPayments(payments.map((p) => p.id), client);
    const paymentRemaining = new Map();
    const allocatedPaymentIds = new Set();
    for (const p of payments) {
        const pAmount = roundCurrency(Math.max(0, Number(p.amount || 0)));
        paymentRemaining.set(p.id, pAmount);
    }
    // Pass 1: Explicit invoice allocations from payment_allocations
    for (const p of payments) {
        const allocs = (allocationsMap.get(p.id) || []).filter((a) => invoiceById.has(a.invoiceId));
        if (allocs.length === 0)
            continue;
        allocatedPaymentIds.add(p.id);
        // Order allocations by target invoice dueDate ascending so trimming on smaller edits is deterministic
        const sortedAllocs = [...allocs].sort((a, b) => {
            const invA = invoiceById.get(a.invoiceId);
            const invB = invoiceById.get(b.invoiceId);
            return String(invA?.dueDate || '').localeCompare(String(invB?.dueDate || ''));
        });
        let remPay = paymentRemaining.get(p.id) || 0;
        for (const alloc of sortedAllocs) {
            if (remPay <= 0.005)
                break;
            const inv = invoiceById.get(alloc.invoiceId);
            if (!inv)
                continue;
            const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
            const alreadyPaid = paidByInvoice.get(inv.id) || 0;
            const room = roundCurrency(Math.max(0, invAmount - alreadyPaid));
            if (room <= 0.005)
                continue;
            const desired = roundCurrency(Math.max(0, Number(alloc.allocatedAmount || 0)));
            const apply = roundCurrency(Math.min(desired, room, remPay));
            if (apply > 0) {
                paidByInvoice.set(inv.id, roundCurrency(alreadyPaid + apply));
                remPay = roundCurrency(remPay - apply);
            }
        }
        paymentRemaining.set(p.id, remPay);
    }
    // Pass 2: Same billing month (YYYY-MM) match for legacy / unallocated payments
    for (const p of payments) {
        if (allocatedPaymentIds.has(p.id))
            continue;
        let remPay = paymentRemaining.get(p.id) || 0;
        if (remPay <= 0.005)
            continue;
        const payMonth = getYearMonth(p.dueDate) || getYearMonth(p.paidDate);
        if (!payMonth)
            continue;
        for (const inv of invoices) {
            if (remPay <= 0.005)
                break;
            if (getYearMonth(inv.dueDate) !== payMonth)
                continue;
            const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
            const alreadyPaid = paidByInvoice.get(inv.id) || 0;
            const room = roundCurrency(Math.max(0, invAmount - alreadyPaid));
            if (room <= 0.005)
                continue;
            const apply = roundCurrency(Math.min(remPay, room));
            if (apply > 0) {
                paidByInvoice.set(inv.id, roundCurrency(alreadyPaid + apply));
                remPay = roundCurrency(remPay - apply);
            }
        }
        paymentRemaining.set(p.id, remPay);
    }
    // Pass 3: FIFO fallback (oldest dueDate first) for any remaining unallocated payment credit
    for (const p of payments) {
        if (allocatedPaymentIds.has(p.id))
            continue;
        let remPay = paymentRemaining.get(p.id) || 0;
        if (remPay <= 0.005)
            continue;
        for (const inv of invoices) {
            if (remPay <= 0.005)
                break;
            const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
            const alreadyPaid = paidByInvoice.get(inv.id) || 0;
            const room = roundCurrency(Math.max(0, invAmount - alreadyPaid));
            if (room <= 0.005)
                continue;
            const apply = roundCurrency(Math.min(remPay, room));
            if (apply > 0) {
                paidByInvoice.set(inv.id, roundCurrency(alreadyPaid + apply));
                remPay = roundCurrency(remPay - apply);
            }
        }
        paymentRemaining.set(p.id, remPay);
    }
    // Persist updated paidAmount, balance, and status for invoices whose figures changed
    const todayStr = getNyTodayDateStr();
    for (const inv of invoices) {
        const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
        let nextPaid = roundCurrency(Math.min(invAmount, Math.max(0, paidByInvoice.get(inv.id) || 0)));
        let nextBalance = roundCurrency(Math.max(0, invAmount - nextPaid));
        let nextStatus = inv.status || 'Sent';
        if (nextBalance <= 0.005) {
            nextPaid = invAmount;
            nextBalance = 0;
            nextStatus = 'Paid';
        }
        else if (nextPaid > 0.005) {
            nextStatus = 'Partially Paid';
        }
        else {
            const dueStr = String(inv.dueDate || '').split('T')[0];
            if (inv.status === 'Draft') {
                nextStatus = 'Draft';
            }
            else if (dueStr && dueStr < todayStr) {
                nextStatus = 'Overdue';
            }
            else {
                nextStatus = 'Sent';
            }
        }
        const prevPaid = roundCurrency(Number(inv.paidAmount || 0));
        const prevBal = inv.balance !== undefined && inv.balance !== null ? roundCurrency(Number(inv.balance)) : -1;
        if (Math.abs(prevPaid - nextPaid) > 0.005 ||
            Math.abs(prevBal - nextBalance) > 0.005 ||
            inv.status !== nextStatus) {
            await client.invoice.update({
                where: { id: inv.id },
                data: {
                    paidAmount: nextPaid,
                    balance: nextBalance,
                    status: nextStatus,
                },
            });
        }
    }
}
/**
 * Background startup/company reconciliation to heal any pre-existing unsynced tenant balances.
 */
async function reconcileAllTenantsWithPayments(companyId) {
    await ensurePaymentAllocationsTable();
    const paymentTenants = await database_1.default.rentPayment.findMany({
        where: {
            tenantId: { not: null },
            status: { in: VALID_SETTLED_PAYMENT_STATUSES },
            ...(companyId ? { companyId } : {}),
        },
        select: { tenantId: true, companyId: true },
        distinct: ['tenantId'],
    });
    let reconciledCount = 0;
    for (const row of paymentTenants) {
        if (!row.tenantId)
            continue;
        await reconcileTenantInvoices(row.tenantId, database_1.default, {
            companyId: row.companyId || companyId || null,
            skipIfNoPayments: true,
        }).catch((err) => {
            console.warn(`[ReconcileStartup] Failed for tenant ${row.tenantId}:`, err?.message || err);
        });
        reconciledCount++;
    }
    return reconciledCount;
}
