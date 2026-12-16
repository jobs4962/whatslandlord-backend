import prisma from '../config/database';
import { AppError } from './appError';
import { getSoftDeletedSets, isDeletedUnitRecord } from './restoreBinFilter';

export interface CompanyUsageSummary {
  currentProperties: number;
  currentUnits: number;
  maxProperties: number;
  maxUnits: number;
  isTier4: boolean;
  includedUnits: number;
  extraUnits: number;
  overageRatePerUnit: number;
  monthlyOverageAmount: number;
  planName: string;
  planType: string;
}

export const roundCents = (val: number): number => Math.round((Number(val) || 0) * 100) / 100;

export async function countCompanyActiveProperties(companyId: string): Promise<number> {
  return prisma.property.count({
    where: {
      companyId,
      status: { notIn: ['Inactive', 'Deleted'] as any },
    },
  });
}

export async function countCompanyActiveUnits(companyId: string): Promise<number> {
  const sets = await getSoftDeletedSets(companyId);
  const deletedUnitIds = Array.from(sets.units);

  const units = await prisma.unit.findMany({
    where: {
      property: {
        companyId,
        status: { notIn: ['Inactive', 'Deleted'] as any },
      },
      ...(deletedUnitIds.length > 0 ? { id: { notIn: deletedUnitIds } } : {}),
    },
    select: {
      id: true,
      propertyId: true,
      unitNumber: true,
    },
  });

  if (sets.deletedUnitKeys.size === 0) return units.length;
  return units.filter((u) => !isDeletedUnitRecord(sets, u.propertyId, u.unitNumber)).length;
}

export async function findMatchingSaaSPlan(planName?: string | null) {
  const raw = String(planName || '').trim().toLowerCase();
  if (!raw) return null;
  const plans = await prisma.saaSPlan.findMany().catch(() => []);
  // Exact match first, then prefix/substring match (e.g. "Tier 4 (Yearly)" -> "Tier 4")
  return (
    plans.find((p) => p.name.trim().toLowerCase() === raw) ||
    plans.find((p) => raw.startsWith(p.name.trim().toLowerCase())) ||
    plans.find((p) => raw.includes(p.name.trim().toLowerCase())) ||
    null
  );
}

export function isTier4PlanName(planName?: string | null): boolean {
  const lower = String(planName || '').trim().toLowerCase();
  return lower.includes('tier 4') || lower.includes('tier-4') || lower.includes('tier4');
}

export async function getCompanyUsageSummary(companyId: string): Promise<CompanyUsageSummary | null> {
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) return null;

  const [currentProperties, currentUnits, matchingPlan] = await Promise.all([
    countCompanyActiveProperties(companyId),
    countCompanyActiveUnits(companyId),
    findMatchingSaaSPlan(company.planName),
  ]);

  const overageRatePerUnit = Number((matchingPlan as any)?.overagePricePerUnit ?? 0);
  const isTier4 = isTier4PlanName(company.planName) || overageRatePerUnit > 0;
  const effectiveOverageRate = isTier4 ? (overageRatePerUnit > 0 ? overageRatePerUnit : 0.5) : 0;

  const maxProperties = company.maxProperties ?? 999999;
  const maxUnits = company.maxUnits ?? 999999;
  const includedUnits = isTier4 ? (maxUnits < 999999 ? maxUnits : 100) : maxUnits;
  const extraUnits = isTier4 ? Math.max(0, currentUnits - includedUnits) : 0;
  const monthlyOverageAmount = isTier4 ? roundCents(extraUnits * effectiveOverageRate) : 0;

  return {
    currentProperties,
    currentUnits,
    maxProperties,
    maxUnits,
    isTier4,
    includedUnits,
    extraUnits,
    overageRatePerUnit: effectiveOverageRate,
    monthlyOverageAmount,
    planName: company.planName,
    planType: company.planType,
  };
}

export async function assertPropertyLimit(companyId: string | undefined, addCount = 1): Promise<void> {
  if (!companyId || addCount <= 0) return;
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) return;

  const maxLimit = company.maxProperties ?? 999999;
  if (maxLimit >= 999999) return;

  const currentCount = await countCompanyActiveProperties(companyId);
  if (currentCount + addCount > maxLimit) {
    const noun = addCount > 1 ? `adding ${addCount} properties (current: ${currentCount})` : `creating more (${currentCount}/${maxLimit})`;
    throw new AppError(
      `Property creation limit reached! Your plan (${company.planName}) permits up to ${maxLimit} properties, and ${noun} exceeds this limit. Please upgrade your subscription plan.`,
      403,
      'PLAN_LIMIT_EXCEEDED'
    );
  }
}

export async function assertUnitLimit(
  companyId: string | undefined,
  addCount = 1
): Promise<{ isTier4: boolean; currentUnits: number; extraUnitsAfter: number }> {
  if (!companyId || addCount <= 0) {
    return { isTier4: false, currentUnits: 0, extraUnitsAfter: 0 };
  }
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) {
    return { isTier4: false, currentUnits: 0, extraUnitsAfter: 0 };
  }

  const [currentUnits, matchingPlan] = await Promise.all([
    countCompanyActiveUnits(companyId),
    findMatchingSaaSPlan(company.planName),
  ]);

  const overageRate = Number((matchingPlan as any)?.overagePricePerUnit ?? 0);
  const isTier4 = isTier4PlanName(company.planName) || overageRate > 0;

  if (isTier4) {
    const included = company.maxUnits && company.maxUnits < 999999 ? company.maxUnits : 100;
    const extraUnitsAfter = Math.max(0, currentUnits + addCount - included);
    return { isTier4: true, currentUnits, extraUnitsAfter };
  }

  const maxUnitsLimit = company.maxUnits ?? 999999;
  if (maxUnitsLimit < 999999 && currentUnits + addCount > maxUnitsLimit) {
    const noun =
      addCount > 1
        ? `adding ${addCount} units (current: ${currentUnits})`
        : `creating more (${currentUnits}/${maxUnitsLimit})`;
    throw new AppError(
      `Unit creation limit reached! Your plan (${company.planName}) permits up to ${maxUnitsLimit} units, and ${noun} exceeds this limit. Please upgrade your subscription plan.`,
      403,
      'PLAN_LIMIT_EXCEEDED'
    );
  }

  return { isTier4: false, currentUnits, extraUnitsAfter: 0 };
}

