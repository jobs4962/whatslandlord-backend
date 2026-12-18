import prisma from '../config/database';
import { AppError } from './appError';
import { getSoftDeletedSets, isDeletedUnitRecord } from './restoreBinFilter';

export const EXTRA_PROPERTY_MONTHLY_RATE = 1;
export const TIER4_MAX_LIMIT = 200;

export interface CompanyUsageSummary {
  currentProperties: number;
  currentUnits: number;
  maxProperties: number;
  maxUnits: number;
  isTier4: boolean;
  extraProperties: number;
  overageRatePerProperty: number;
  includedUnits: number;
  extraUnits: number;
  overageRatePerUnit: number;
  monthlyOverageAmount: number;
  planName: string;
  planType: string;
}

export const roundCents = (val: number): number => Math.round((Number(val) || 0) * 100) / 100;

export function isTier4PlanName(planName?: string | null): boolean {
  const lower = String(planName || '').trim().toLowerCase();
  return lower.includes('tier 4') || lower.includes('tier-4') || lower.includes('tier4');
}

export function resolveEffectiveCompanyCaps(
  company: { planName?: string | null; maxProperties?: number | null; maxUnits?: number | null },
  matchingPlan?: { maxProperties?: number | null; maxUnits?: number | null } | null
): { maxProperties: number; maxUnits: number; isTier4: boolean } {
  const isTier4 = isTier4PlanName(company.planName);
  let maxProperties = company.maxProperties ?? matchingPlan?.maxProperties ?? 999999;
  let maxUnits = company.maxUnits ?? matchingPlan?.maxUnits ?? 999999;

  if (isTier4) {
    // Normalize legacy Unlimited / 100-unit Tier 4 records to the updated 200/200 cap
    if (maxProperties >= 999999) {
      maxProperties =
        matchingPlan?.maxProperties && matchingPlan.maxProperties < 999999
          ? matchingPlan.maxProperties
          : TIER4_MAX_LIMIT;
    }
    if (maxUnits >= 999999 || maxUnits === 100) {
      maxUnits =
        matchingPlan?.maxUnits && matchingPlan.maxUnits < 999999 && matchingPlan.maxUnits !== 100
          ? matchingPlan.maxUnits
          : TIER4_MAX_LIMIT;
    }
  }

  return { maxProperties, maxUnits, isTier4 };
}

export function calculateExtraPropertyCharge(
  currentProperties: number,
  maxProperties: number
): { extraProperties: number; monthlyOverageAmount: number } {
  if (!maxProperties || maxProperties >= 999999) {
    return { extraProperties: 0, monthlyOverageAmount: 0 };
  }
  const extraProperties = Math.max(0, Number(currentProperties || 0) - maxProperties);
  return {
    extraProperties,
    monthlyOverageAmount: roundCents(extraProperties * EXTRA_PROPERTY_MONTHLY_RATE),
  };
}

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

export async function getCompanyUsageSummary(companyId: string): Promise<CompanyUsageSummary | null> {
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) return null;

  const [currentProperties, currentUnits, matchingPlan] = await Promise.all([
    countCompanyActiveProperties(companyId),
    countCompanyActiveUnits(companyId),
    findMatchingSaaSPlan(company.planName),
  ]);

  const { maxProperties, maxUnits, isTier4 } = resolveEffectiveCompanyCaps(company, matchingPlan);
  const { extraProperties, monthlyOverageAmount } = calculateExtraPropertyCharge(currentProperties, maxProperties);

  return {
    currentProperties,
    currentUnits,
    maxProperties,
    maxUnits,
    isTier4,
    extraProperties,
    overageRatePerProperty: EXTRA_PROPERTY_MONTHLY_RATE,
    includedUnits: maxUnits,
    extraUnits: 0,
    overageRatePerUnit: 0,
    monthlyOverageAmount,
    planName: company.planName,
    planType: company.planType,
  };
}

export async function assertPropertyLimit(companyId: string | undefined, addCount = 1): Promise<void> {
  if (!companyId || addCount <= 0) return;
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) return;

  const matchingPlan = isTier4PlanName(company.planName) ? await findMatchingSaaSPlan(company.planName) : null;
  const { maxProperties: maxLimit, isTier4 } = resolveEffectiveCompanyCaps(company, matchingPlan);
  if (maxLimit >= 999999) return;

  const currentCount = await countCompanyActiveProperties(companyId);
  if (currentCount + addCount > maxLimit) {
    const noun = addCount > 1 ? `adding ${addCount} properties (current: ${currentCount})` : `creating more (${currentCount}/${maxLimit})`;
    const cta = isTier4
      ? `Any portfolio above ${maxLimit} properties/units — please email us at sales@whatslandlord.com.`
      : 'Please upgrade your subscription plan.';
    throw new AppError(
      `Property creation limit reached! Your plan (${company.planName}) permits up to ${maxLimit} properties, and ${noun} exceeds this limit. ${cta}`,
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
    isTier4PlanName(company.planName) ? findMatchingSaaSPlan(company.planName) : Promise.resolve(null),
  ]);

  const { maxUnits: maxUnitsLimit, isTier4 } = resolveEffectiveCompanyCaps(company, matchingPlan);

  if (maxUnitsLimit < 999999 && currentUnits + addCount > maxUnitsLimit) {
    const noun =
      addCount > 1
        ? `adding ${addCount} units (current: ${currentUnits})`
        : `creating more (${currentUnits}/${maxUnitsLimit})`;
    const cta = isTier4
      ? `Any portfolio above ${maxUnitsLimit} properties/units — please email us at sales@whatslandlord.com.`
      : 'Please upgrade your subscription plan.';
    throw new AppError(
      `Unit creation limit reached! Your plan (${company.planName}) permits up to ${maxUnitsLimit} units, and ${noun} exceeds this limit. ${cta}`,
      403,
      'PLAN_LIMIT_EXCEEDED'
    );
  }

  return { isTier4, currentUnits, extraUnitsAfter: 0 };
}

