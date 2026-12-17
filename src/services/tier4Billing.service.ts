import prisma from '../config/database';
import { getNewYorkDate, getNewYorkDateStr } from './billingAutomation.service';
import {
  countCompanyActiveUnits,
  findMatchingSaaSPlan,
  isTier4PlanName,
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

/**
 * Keeps any unpaid Pending Tier 4 cycle/overage invoice synchronized with live active unit counts.
 * Paid historical invoices are never modified.
 */
export async function syncCompanyPendingOverageInvoice(companyId: string) {
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) return null;

  const matchingPlan = await findMatchingSaaSPlan(company.planName);
  const overageRate = Number((matchingPlan as any)?.overagePricePerUnit ?? 0) || 0.5;
  const isTier4 = isTier4PlanName(company.planName) || Number((matchingPlan as any)?.overagePricePerUnit ?? 0) > 0;
  if (!isTier4) return null;

  const includedUnits = company.maxUnits && company.maxUnits < 999999 ? company.maxUnits : 100;
  const activeUnits = await countCompanyActiveUnits(companyId);
  const extraUnits = Math.max(0, activeUnits - includedUnits);
  const overageAmount = roundCents(extraUnits * overageRate);
  const baseMonthlyPrice = Number(matchingPlan?.price ?? 75) || 75;

  const pendingInvoices = await prisma.saaSInvoice.findMany({
    where: {
      companyId,
      status: 'Pending',
      OR: [
        { transactionId: { startsWith: 'T4-Y-OVG-' } },
        { transactionId: { startsWith: 'T4-M-' } },
      ],
    },
    orderBy: { createdAt: 'desc' },
  });

  let activePendingInvoice: any = null;

  for (const inv of pendingInvoices) {
    const txId = String(inv.transactionId || '');
    if (txId.startsWith('T4-Y-OVG-')) {
      if (extraUnits <= 0 || overageAmount <= 0) {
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
    } else if (txId.startsWith('T4-M-')) {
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
    activeUnits,
    includedUnits,
    extraUnits,
    overageRate,
    overageAmount,
    baseMonthlyPrice,
  };
}

/**
 * Idempotent daily US Eastern Time (America/New_York) cron job for Tier 4 billing & overage.
 * - Never duplicates invoices across repeated runs or restarts (deterministic period key in transactionId).
 * - Uses live active unit snapshot (deleted/removed units are never charged; re-creating does not double count).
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
      const matchingPlan = await findMatchingSaaSPlan(company.planName);
      const planOverage = Number((matchingPlan as any)?.overagePricePerUnit ?? 0);
      const isTier4 = isTier4PlanName(company.planName) || planOverage > 0;
      if (!isTier4) continue;

      processed++;
      const overageRate = planOverage > 0 ? planOverage : 0.5;
      const includedUnits = company.maxUnits && company.maxUnits < 999999 ? company.maxUnits : 100;
      const activeUnits = await countCompanyActiveUnits(company.id);
      const extraUnits = Math.max(0, activeUnits - includedUnits);
      const overageAmount = roundCents(extraUnits * overageRate);

      const pType = String(company.planType || '').toUpperCase();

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
        const periodKey = `T4-Y-OVG-${company.id}-${cycleDateStr}`;

        const existing = await prisma.saaSInvoice.findFirst({
          where: {
            companyId: company.id,
            status: { in: ['Pending', 'Paid'] },
            OR: [
              { transactionId: periodKey },
              { transactionId: { startsWith: `${periodKey} |` } },
            ],
          },
        });

        if (existing) {
          if (existing.status === 'Pending') {
            await syncCompanyPendingOverageInvoice(company.id);
          }
          continue;
        }

        if (extraUnits > 0 && overageAmount > 0) {
          await prisma.saaSInvoice.create({
            data: {
              companyId: company.id,
              companyName: company.name,
              planType: 'TIER4_OVERAGE_MONTHLY',
              amount: overageAmount,
              status: 'Pending',
              dueDate: cycleDueDate,
              paidDate: null,
              transactionId: periodKey,
            },
          });
          created++;
        }
      } else if (pType === 'MONTHLY' && company.planEndsAt) {
        const endsNyMidnight = toNyMidnightUTC(company.planEndsAt);
        const endsNyStr = formatUTCDateStr(endsNyMidnight);
        if (endsNyStr > todayNyStr) {
          await syncCompanyPendingOverageInvoice(company.id);
          continue;
        }

        const periodKey = `T4-M-${company.id}-${endsNyStr}`;
        const existing = await prisma.saaSInvoice.findFirst({
          where: {
            companyId: company.id,
            status: { in: ['Pending', 'Paid'] },
            OR: [
              { transactionId: periodKey },
              { transactionId: { startsWith: `${periodKey} |` } },
            ],
          },
        });

        if (existing) {
          if (existing.status === 'Pending') {
            await syncCompanyPendingOverageInvoice(company.id);
          }
          continue;
        }

        const baseMonthly = Number(matchingPlan?.price ?? 75) || 75;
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

