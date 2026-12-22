"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.syncCompanyPendingOverageInvoice = syncCompanyPendingOverageInvoice;
exports.processTier4SaaSBilling = processTier4SaaSBilling;
const database_1 = __importDefault(require("../config/database"));
const billingAutomation_service_1 = require("./billingAutomation.service");
const companyLimits_1 = require("../utils/companyLimits");
let isTier4CronRunning = false;
const DAY_MS = 24 * 60 * 60 * 1000;
function toNyMidnightUTC(input) {
    const str = (0, billingAutomation_service_1.getNewYorkDateStr)(input);
    const [y, m, d] = str.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d));
}
function formatUTCDateStr(d) {
    return d.toISOString().split('T')[0];
}
const OVERAGE_PENDING_PREFIXES = ['DWG-Y-OVG-', 'DWG-M-', 'T4-Y-OVG-', 'T4-M-'];
/**
 * Keeps any unpaid Pending downgrade/cycle invoice synchronized with live active property counts.
 * Paid historical invoices are never modified.
 */
async function syncCompanyPendingOverageInvoice(companyId) {
    const company = await database_1.default.company.findUnique({ where: { id: companyId } });
    if (!company)
        return null;
    const [matchingPlan, activeProperties] = await Promise.all([
        (0, companyLimits_1.findMatchingSaaSPlan)(company.planName),
        (0, companyLimits_1.countCompanyActiveProperties)(companyId),
    ]);
    const { maxProperties } = (0, companyLimits_1.resolveEffectiveCompanyCaps)(company, matchingPlan);
    const { extraProperties, monthlyOverageAmount: overageAmount } = (0, companyLimits_1.calculateExtraPropertyCharge)(activeProperties, maxProperties);
    const baseMonthlyPrice = Number(matchingPlan?.price ?? 15) || 15;
    const pendingInvoices = await database_1.default.saaSInvoice.findMany({
        where: {
            companyId,
            status: 'Pending',
            OR: OVERAGE_PENDING_PREFIXES.map((prefix) => ({ transactionId: { startsWith: prefix } })),
        },
        orderBy: { createdAt: 'desc' },
    });
    let activePendingInvoice = null;
    for (const inv of pendingInvoices) {
        const txId = String(inv.transactionId || '');
        if (txId.startsWith('DWG-Y-OVG-') || txId.startsWith('T4-Y-OVG-')) {
            if (extraProperties <= 0 || overageAmount <= 0) {
                await database_1.default.saaSInvoice.update({
                    where: { id: inv.id },
                    data: { status: 'Cancelled', amount: 0 },
                });
            }
            else {
                const updated = inv.amount !== overageAmount
                    ? await database_1.default.saaSInvoice.update({
                        where: { id: inv.id },
                        data: { amount: overageAmount },
                    })
                    : inv;
                if (!activePendingInvoice)
                    activePendingInvoice = updated;
            }
        }
        else if (txId.startsWith('DWG-M-') || txId.startsWith('T4-M-')) {
            const combined = (0, companyLimits_1.roundCents)(baseMonthlyPrice + overageAmount);
            const updated = inv.amount !== combined
                ? await database_1.default.saaSInvoice.update({
                    where: { id: inv.id },
                    data: { amount: combined },
                })
                : inv;
            if (!activePendingInvoice)
                activePendingInvoice = updated;
        }
    }
    return {
        activePendingInvoice,
        activeProperties,
        maxProperties,
        extraProperties,
        overageRate: companyLimits_1.EXTRA_PROPERTY_MONTHLY_RATE,
        overageAmount,
        baseMonthlyPrice,
    };
}
/**
 * Idempotent daily US Eastern Time (America/New_York) cron job for downgrade extra-property billing ($1/property/mo).
 * - Never duplicates invoices across repeated runs or restarts (deterministic period key in transactionId).
 * - Uses live active property snapshot (deleted/inactive properties are never charged).
 */
async function processTier4SaaSBilling() {
    if (isTier4CronRunning) {
        return { processed: 0, created: 0 };
    }
    isTier4CronRunning = true;
    let processed = 0;
    let created = 0;
    try {
        const todayNyMidnight = (0, billingAutomation_service_1.getNewYorkDate)();
        const todayNyStr = formatUTCDateStr(todayNyMidnight);
        const companies = await database_1.default.company.findMany({
            where: {
                status: 'Active',
            },
        });
        for (const company of companies) {
            const pType = String(company.planType || '').toUpperCase();
            if (pType === 'FREE_TRIAL')
                continue;
            const [matchingPlan, activeProperties] = await Promise.all([
                (0, companyLimits_1.findMatchingSaaSPlan)(company.planName),
                (0, companyLimits_1.countCompanyActiveProperties)(company.id),
            ]);
            const { maxProperties } = (0, companyLimits_1.resolveEffectiveCompanyCaps)(company, matchingPlan);
            const { extraProperties, monthlyOverageAmount: overageAmount } = (0, companyLimits_1.calculateExtraPropertyCharge)(activeProperties, maxProperties);
            // Sync any existing pending invoices first (e.g. if properties dropped below cap)
            if (extraProperties <= 0 || overageAmount <= 0) {
                await syncCompanyPendingOverageInvoice(company.id);
                continue;
            }
            processed++;
            if (pType === 'YEARLY') {
                const anchorSource = company.overageAnchorDate || company.createdAt;
                const anchorMidnight = toNyMidnightUTC(anchorSource);
                const daysElapsed = Math.floor((todayNyMidnight.getTime() - anchorMidnight.getTime()) / DAY_MS);
                const completedCycles = Math.floor(daysElapsed / 30);
                if (completedCycles < 1) {
                    await syncCompanyPendingOverageInvoice(company.id);
                    continue;
                }
                const cycleDueDate = new Date(anchorMidnight.getTime() + completedCycles * 30 * DAY_MS);
                const cycleDateStr = formatUTCDateStr(cycleDueDate);
                const periodKey = `DWG-Y-OVG-${company.id}-${cycleDateStr}`;
                const legacyKey = `T4-Y-OVG-${company.id}-${cycleDateStr}`;
                const existing = await database_1.default.saaSInvoice.findFirst({
                    where: {
                        companyId: company.id,
                        status: { in: ['Pending', 'Paid'] },
                        OR: [
                            { transactionId: periodKey },
                            { transactionId: { startsWith: `${periodKey} |` } },
                            { transactionId: legacyKey },
                            { transactionId: { startsWith: `${legacyKey} |` } },
                        ],
                    },
                });
                if (existing) {
                    if (existing.status === 'Pending') {
                        await syncCompanyPendingOverageInvoice(company.id);
                    }
                    continue;
                }
                await database_1.default.saaSInvoice.create({
                    data: {
                        companyId: company.id,
                        companyName: company.name,
                        planType: 'DOWNGRADE_OVERAGE_MONTHLY',
                        amount: overageAmount,
                        status: 'Pending',
                        dueDate: cycleDueDate,
                        paidDate: null,
                        transactionId: periodKey,
                    },
                });
                created++;
            }
            else if (pType === 'MONTHLY' && company.planEndsAt) {
                const endsNyMidnight = toNyMidnightUTC(company.planEndsAt);
                const endsNyStr = formatUTCDateStr(endsNyMidnight);
                if (endsNyStr > todayNyStr) {
                    await syncCompanyPendingOverageInvoice(company.id);
                    continue;
                }
                const periodKey = `DWG-M-${company.id}-${endsNyStr}`;
                const legacyKey = `T4-M-${company.id}-${endsNyStr}`;
                const existing = await database_1.default.saaSInvoice.findFirst({
                    where: {
                        companyId: company.id,
                        status: { in: ['Pending', 'Paid'] },
                        OR: [
                            { transactionId: periodKey },
                            { transactionId: { startsWith: `${periodKey} |` } },
                            { transactionId: legacyKey },
                            { transactionId: { startsWith: `${legacyKey} |` } },
                        ],
                    },
                });
                if (existing) {
                    if (existing.status === 'Pending') {
                        await syncCompanyPendingOverageInvoice(company.id);
                    }
                    continue;
                }
                const baseMonthly = Number(matchingPlan?.price ?? 15) || 15;
                const combinedAmount = (0, companyLimits_1.roundCents)(baseMonthly + overageAmount);
                await database_1.default.saaSInvoice.create({
                    data: {
                        companyId: company.id,
                        companyName: company.name,
                        planType: 'MONTHLY',
                        amount: combinedAmount,
                        status: 'Pending',
                        dueDate: endsNyMidnight,
                        paidDate: null,
                        transactionId: periodKey,
                    },
                });
                created++;
            }
        }
    }
    finally {
        isTier4CronRunning = false;
    }
    return { processed, created };
}
