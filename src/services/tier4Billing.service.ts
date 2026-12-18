import prisma from '../config/database';
import { getNewYorkDate, getNewYorkDateStr } from './billingAutomation.service';
import {
  EXTRA_PROPERTY_MONTHLY_RATE,
  calculateExtraPropertyCharge,
  countCompanyActiveProperties,
  findMatchingSaaSPlan,
  resolveEffectiveCompanyCaps,
  roundCents,
} from '../utils/companyLimits';

let isTier4CronRunning = false;

const DAY_MS = 24 * 60 * 60 * 1000;

function toNyMidnightUTC(input: Date | string): Date {
  const str = getNewYorkDateStr(input);
  const [y, m, d] = str.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatUTCDateStr(d: Date): string {
  return d.toISOString().split('T')[0];
}

const OVERAGE_PENDING_PREFIXES = ['DWG-Y-OVG-', 'DWG-M-', 'T4-Y-OVG-', 'T4-M-'];

/**
 * Keeps any unpaid Pending downgrade/cycle invoice synchronized with live active property counts.
 * Paid historical invoices are never modified.
 */
export async function syncCompanyPendingOverageInvoice(companyId: string) {
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) return null;

  const [matchingPlan, activeProperties] = await Promise.all([
    findMatchingSaaSPlan(company.planName),
    countCompanyActiveProperties(companyId),
  ]);

  const { maxProperties } = resolveEffectiveCompanyCaps(company, matchingPlan);
  const { extraProperties, monthlyOverageAmount: overageAmount } = calculateExtraPropertyCharge(
    activeProperties,
    maxProperties
  );
  const baseMonthlyPrice = Number(matchingPlan?.price ?? 15) || 15;

  const pendingInvoices = await prisma.saaSInvoice.findMany({
    where: {
      companyId,
      status: 'Pending',
      OR: OVERAGE_PENDING_PREFIXES.map((prefix) => ({ transactionId: { startsWith: prefix } })),
    },
    orderBy: { createdAt: 'desc' },
  });

  let activePendingInvoice: any = null;

  for (const inv of pendingInvoices) {
    const txId = String(inv.transactionId || '');
    if (txId.startsWith('DWG-Y-OVG-') || txId.startsWith('T4-Y-OVG-')) {
      if (extraProperties <= 0 || overageAmount <= 0) {
        await prisma.saaSInvoice.update({
          where: { id: inv.id },
          data: { status: 'Cancelled', amount: 0 },
        });
      } else {
        const updated =
          inv.amount !== overageAmount
            ? await prisma.saaSInvoice.update({
                where: { id: inv.id },
                data: { amount: overageAmount },
              })
            : inv;
        if (!activePendingInvoice) activePendingInvoice = updated;
      }
    } else if (txId.startsWith('DWG-M-') || txId.startsWith('T4-M-')) {
      const combined = roundCents(baseMonthlyPrice + overageAmount);
      const updated =
        inv.amount !== combined
          ? await prisma.saaSInvoice.update({
              where: { id: inv.id },
              data: { amount: combined },
            })
          : inv;
      if (!activePendingInvoice) activePendingInvoice = updated;
    }
  }

  return {
    activePendingInvoice,
    activeProperties,
    maxProperties,
    extraProperties,
    overageRate: EXTRA_PROPERTY_MONTHLY_RATE,
    overageAmount,
    baseMonthlyPrice,
  };
}

/**
 * Idempotent daily US Eastern Time (America/New_York) cron job for downgrade extra-property billing ($1/property/mo).
 * - Never duplicates invoices across repeated runs or restarts (deterministic period key in transactionId).
 * - Uses live active property snapshot (deleted/inactive properties are never charged).
 */
export async function processTier4SaaSBilling(): Promise<{ processed: number; created: number }> {
  if (isTier4CronRunning) {
    return { processed: 0, created: 0 };
  }
  isTier4CronRunning = true;

  let processed = 0;
  let created = 0;

  try {
    const todayNyMidnight = getNewYorkDate();
    const todayNyStr = formatUTCDateStr(todayNyMidnight);

    const companies = await prisma.company.findMany({
      where: {
        status: 'Active',
      },
    });

    for (const company of companies) {
      const pType = String(company.planType || '').toUpperCase();
      if (pType === 'FREE_TRIAL') continue;

      const [matchingPlan, activeProperties] = await Promise.all([
        findMatchingSaaSPlan(company.planName),
        countCompanyActiveProperties(company.id),
      ]);

      const { maxProperties } = resolveEffectiveCompanyCaps(company, matchingPlan);
      const { extraProperties, monthlyOverageAmount: overageAmount } = calculateExtraPropertyCharge(
        activeProperties,
        maxProperties
      );

      // Sync any existing pending invoices first (e.g. if properties dropped below cap)
      if (extraProperties <= 0 || overageAmount <= 0) {
        await syncCompanyPendingOverageInvoice(company.id);
        continue;
      }

      processed++;

      if (pType === 'YEARLY') {
        const anchorSource = (company as any).overageAnchorDate || company.createdAt;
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

        const existing = await prisma.saaSInvoice.findFirst({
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

        await prisma.saaSInvoice.create({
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
      } else if (pType === 'MONTHLY' && company.planEndsAt) {
        const endsNyMidnight = toNyMidnightUTC(company.planEndsAt);
        const endsNyStr = formatUTCDateStr(endsNyMidnight);
        if (endsNyStr > todayNyStr) {
          await syncCompanyPendingOverageInvoice(company.id);
          continue;
        }

        const periodKey = `DWG-M-${company.id}-${endsNyStr}`;
        const legacyKey = `T4-M-${company.id}-${endsNyStr}`;
        const existing = await prisma.saaSInvoice.findFirst({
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
        const combinedAmount = roundCents(baseMonthly + overageAmount);

        await prisma.saaSInvoice.create({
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
  } finally {
    isTier4CronRunning = false;
  }

  return { processed, created };
}

