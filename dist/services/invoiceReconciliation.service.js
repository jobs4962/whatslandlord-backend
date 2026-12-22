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
exports.buildResolvedAllocations = buildResolvedAllocations;
exports.applyAllocationsToSelectedInvoicesOnly = applyAllocationsToSelectedInvoicesOnly;
exports.revertExplicitAllocationsForPayment = revertExplicitAllocationsForPayment;
exports.applyUnlinkedSinglePaymentToInvoices = applyUnlinkedSinglePaymentToInvoices;
const uuid_1 = require("uuid");
const database_1 = __importDefault(require("../config/database"));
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
 * Validates and splits a payment amount across ONLY the selected invoices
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
        const cap = invBal > 0 ? invBal : Math.max(0, invAmount - invPaid);
        if (cap <= 0.005)
            continue;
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
 * Applies explicit allocations ONLY to the selected invoices without touching any other tenant invoices.
 */
async function applyAllocationsToSelectedInvoicesOnly(client, paymentId, tenantId, companyId, resolvedAllocations, paymentStatus = 'Paid') {
    if (!resolvedAllocations || resolvedAllocations.length === 0)
        return;
    await savePaymentAllocations(client, paymentId, tenantId, companyId, resolvedAllocations);
    if (!VALID_SETTLED_PAYMENT_STATUSES.includes(paymentStatus)) {
        return;
    }
    for (const alloc of resolvedAllocations) {
        const inv = await client.invoice.findUnique({ where: { id: alloc.invoiceId } });
        if (!inv)
            continue;
        const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
        const curPaid = roundCurrency(Math.max(0, Number(inv.paidAmount || 0)));
        const curBal = inv.balance !== undefined && inv.balance !== null
            ? roundCurrency(Math.max(0, Number(inv.balance)))
            : roundCurrency(Math.max(0, invAmount - curPaid));
        const applyAmt = roundCurrency(Math.min(alloc.allocatedAmount, Math.max(0, invAmount - curPaid)));
        const nextPaid = roundCurrency(Math.min(invAmount, curPaid + applyAmt));
        const nextBal = roundCurrency(Math.max(0, invAmount - nextPaid));
        const nextStatus = nextBal <= 0.005 ? 'Paid' : nextPaid > 0.005 ? 'Partially Paid' : inv.status;
        if (Math.abs(curPaid - nextPaid) > 0.005 ||
            Math.abs(curBal - nextBal) > 0.005 ||
            inv.status !== nextStatus) {
            await client.invoice.update({
                where: { id: inv.id },
                data: {
                    paidAmount: nextPaid,
                    balance: nextBal,
                    status: nextStatus,
                },
            });
        }
    }
}
/**
 * Reverts ONLY the invoices linked to a specific payment in payment_allocations.
 * Returns true if explicit allocations existed and were reverted; false if legacy unallocated payment.
 */
async function revertExplicitAllocationsForPayment(client, paymentId) {
    const allocMap = await getAllocationsForPayments([paymentId], client);
    const existing = allocMap.get(paymentId) || [];
    if (existing.length === 0)
        return [];
    const todayStr = getNyTodayDateStr();
    for (const alloc of existing) {
        const inv = await client.invoice.findUnique({ where: { id: alloc.invoiceId } }).catch(() => null);
        if (!inv)
            continue;
        const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
        const curPaid = roundCurrency(Math.max(0, Number(inv.paidAmount || 0)));
        const nextPaid = roundCurrency(Math.max(0, curPaid - alloc.allocatedAmount));
        const nextBal = roundCurrency(Math.min(invAmount, Math.max(0, invAmount - nextPaid)));
        let nextStatus = inv.status || 'Sent';
        if (nextBal <= 0.005) {
            nextStatus = 'Paid';
        }
        else if (nextPaid > 0.005) {
            nextStatus = 'Partially Paid';
        }
        else {
            const dueStr = String(inv.dueDate || '').split('T')[0];
            if (inv.status === 'Draft')
                nextStatus = 'Draft';
            else if (dueStr && dueStr < todayStr)
                nextStatus = 'Overdue';
            else
                nextStatus = 'Sent';
        }
        await client.invoice.update({
            where: { id: inv.id },
            data: {
                paidAmount: nextPaid,
                balance: nextBal,
                status: nextStatus,
            },
        });
    }
    await deleteAllocationsForPayment(client, paymentId);
    return existing;
}
/**
 * Fallback ONLY for payments that did not specify any invoiceId / invoiceIds
 * (e.g. online Tenant Portal payments): applies ONLY this single payment amount
 * to unpaid invoices (same billing month first, then oldest dueDate) without touching old payments.
 */
async function applyUnlinkedSinglePaymentToInvoices(client, tenantId, paymentId, companyId, paymentAmount, paymentDueOrPaidDate, paymentStatus = 'Paid') {
    if (!tenantId || !VALID_SETTLED_PAYMENT_STATUSES.includes(paymentStatus))
        return;
    const unpaidInvoices = await client.invoice.findMany({
        where: {
            tenantId,
            ...(companyId ? { companyId } : {}),
            status: { in: ['Sent', 'Overdue', 'Partially Paid', 'Unpaid', 'Draft'] },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
    });
    if (unpaidInvoices.length === 0)
        return;
    const payMonth = getYearMonth(paymentDueOrPaidDate);
    const ordered = payMonth
        ? [
            ...unpaidInvoices.filter((inv) => getYearMonth(inv.dueDate) === payMonth),
            ...unpaidInvoices.filter((inv) => getYearMonth(inv.dueDate) !== payMonth),
        ]
        : unpaidInvoices;
    let remaining = roundCurrency(Math.max(0, paymentAmount));
    const createdAllocs = [];
    for (const inv of ordered) {
        if (remaining <= 0.005)
            break;
        const invAmount = roundCurrency(Math.max(0, Number(inv.amount || 0)));
        const curPaid = roundCurrency(Math.max(0, Number(inv.paidAmount || 0)));
        const curBal = inv.balance !== undefined && inv.balance !== null
            ? roundCurrency(Math.max(0, Number(inv.balance)))
            : roundCurrency(Math.max(0, invAmount - curPaid));
        if (curBal <= 0.005)
            continue;
        const apply = roundCurrency(Math.min(remaining, curBal));
        if (apply <= 0)
            continue;
        createdAllocs.push({ invoiceId: inv.id, allocatedAmount: apply });
        remaining = roundCurrency(remaining - apply);
    }
    if (createdAllocs.length > 0) {
        await applyAllocationsToSelectedInvoicesOnly(client, paymentId, tenantId, companyId, createdAllocs, paymentStatus);
    }
}
