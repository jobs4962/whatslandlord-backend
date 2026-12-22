"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.roundCents = exports.TIER4_MAX_LIMIT = exports.EXTRA_PROPERTY_MONTHLY_RATE = void 0;
exports.isTier4PlanName = isTier4PlanName;
exports.resolveEffectiveCompanyCaps = resolveEffectiveCompanyCaps;
exports.calculateExtraPropertyCharge = calculateExtraPropertyCharge;
exports.countCompanyActiveProperties = countCompanyActiveProperties;
exports.countCompanyActiveUnits = countCompanyActiveUnits;
exports.findMatchingSaaSPlan = findMatchingSaaSPlan;
exports.getCompanyUsageSummary = getCompanyUsageSummary;
exports.assertPropertyLimit = assertPropertyLimit;
exports.assertUnitLimit = assertUnitLimit;
const database_1 = __importDefault(require("../config/database"));
const appError_1 = require("./appError");
const restoreBinFilter_1 = require("./restoreBinFilter");
exports.EXTRA_PROPERTY_MONTHLY_RATE = 1;
exports.TIER4_MAX_LIMIT = 200;
const roundCents = (val) => Math.round((Number(val) || 0) * 100) / 100;
exports.roundCents = roundCents;
function isTier4PlanName(planName) {
    const lower = String(planName || '').trim().toLowerCase();
    return lower.includes('tier 4') || lower.includes('tier-4') || lower.includes('tier4');
}
function resolveEffectiveCompanyCaps(company, matchingPlan) {
    const isTier4 = isTier4PlanName(company.planName);
    let maxProperties = company.maxProperties ?? matchingPlan?.maxProperties ?? 999999;
    let maxUnits = company.maxUnits ?? matchingPlan?.maxUnits ?? 999999;
    if (isTier4) {
        // Normalize legacy Unlimited / 100-unit Tier 4 records to the updated 200/200 cap
        if (maxProperties >= 999999) {
            maxProperties =
                matchingPlan?.maxProperties && matchingPlan.maxProperties < 999999
                    ? matchingPlan.maxProperties
                    : exports.TIER4_MAX_LIMIT;
        }
        if (maxUnits >= 999999 || maxUnits === 100) {
            maxUnits =
                matchingPlan?.maxUnits && matchingPlan.maxUnits < 999999 && matchingPlan.maxUnits !== 100
                    ? matchingPlan.maxUnits
                    : exports.TIER4_MAX_LIMIT;
        }
    }
    return { maxProperties, maxUnits, isTier4 };
}
function calculateExtraPropertyCharge(currentProperties, maxProperties) {
    if (!maxProperties || maxProperties >= 999999) {
        return { extraProperties: 0, monthlyOverageAmount: 0 };
    }
    const extraProperties = Math.max(0, Number(currentProperties || 0) - maxProperties);
    return {
        extraProperties,
        monthlyOverageAmount: (0, exports.roundCents)(extraProperties * exports.EXTRA_PROPERTY_MONTHLY_RATE),
    };
}
async function countCompanyActiveProperties(companyId) {
    return database_1.default.property.count({
        where: {
            companyId,
            status: { notIn: ['Inactive', 'Deleted'] },
        },
    });
}
async function countCompanyActiveUnits(companyId) {
    const sets = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
    const deletedUnitIds = Array.from(sets.units);
    const units = await database_1.default.unit.findMany({
        where: {
            property: {
                companyId,
                status: { notIn: ['Inactive', 'Deleted'] },
            },
            ...(deletedUnitIds.length > 0 ? { id: { notIn: deletedUnitIds } } : {}),
        },
        select: {
            id: true,
            propertyId: true,
            unitNumber: true,
        },
    });
    if (sets.deletedUnitKeys.size === 0)
        return units.length;
    return units.filter((u) => !(0, restoreBinFilter_1.isDeletedUnitRecord)(sets, u.propertyId, u.unitNumber)).length;
}
async function findMatchingSaaSPlan(planName) {
    const raw = String(planName || '').trim().toLowerCase();
    if (!raw)
        return null;
    const plans = await database_1.default.saaSPlan.findMany().catch(() => []);
    // Exact match first, then prefix/substring match (e.g. "Tier 4 (Yearly)" -> "Tier 4")
    return (plans.find((p) => p.name.trim().toLowerCase() === raw) ||
        plans.find((p) => raw.startsWith(p.name.trim().toLowerCase())) ||
        plans.find((p) => raw.includes(p.name.trim().toLowerCase())) ||
        null);
}
async function getCompanyUsageSummary(companyId) {
    const company = await database_1.default.company.findUnique({ where: { id: companyId } });
    if (!company)
        return null;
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
        overageRatePerProperty: exports.EXTRA_PROPERTY_MONTHLY_RATE,
        includedUnits: maxUnits,
        extraUnits: 0,
        overageRatePerUnit: 0,
        monthlyOverageAmount,
        planName: company.planName,
        planType: company.planType,
    };
}
async function assertPropertyLimit(companyId, addCount = 1) {
    if (!companyId || addCount <= 0)
        return;
    const company = await database_1.default.company.findUnique({ where: { id: companyId } });
    if (!company)
        return;
    const matchingPlan = isTier4PlanName(company.planName) ? await findMatchingSaaSPlan(company.planName) : null;
    const { maxProperties: maxLimit, isTier4 } = resolveEffectiveCompanyCaps(company, matchingPlan);
    if (maxLimit >= 999999)
        return;
    const currentCount = await countCompanyActiveProperties(companyId);
    if (currentCount + addCount > maxLimit) {
        const noun = addCount > 1 ? `adding ${addCount} properties (current: ${currentCount})` : `creating more (${currentCount}/${maxLimit})`;
        const cta = isTier4
            ? `Any portfolio above ${maxLimit} properties/units — please email us at sales@whatslandlord.com.`
            : 'Please upgrade your subscription plan.';
        throw new appError_1.AppError(`Property creation limit reached! Your plan (${company.planName}) permits up to ${maxLimit} properties, and ${noun} exceeds this limit. ${cta}`, 403, 'PLAN_LIMIT_EXCEEDED');
    }
}
async function assertUnitLimit(companyId, addCount = 1) {
    if (!companyId || addCount <= 0) {
        return { isTier4: false, currentUnits: 0, extraUnitsAfter: 0 };
    }
    const company = await database_1.default.company.findUnique({ where: { id: companyId } });
    if (!company) {
        return { isTier4: false, currentUnits: 0, extraUnitsAfter: 0 };
    }
    const [currentUnits, matchingPlan] = await Promise.all([
        countCompanyActiveUnits(companyId),
        isTier4PlanName(company.planName) ? findMatchingSaaSPlan(company.planName) : Promise.resolve(null),
    ]);
    const { maxUnits: maxUnitsLimit, isTier4 } = resolveEffectiveCompanyCaps(company, matchingPlan);
    if (maxUnitsLimit < 999999 && currentUnits + addCount > maxUnitsLimit) {
        const noun = addCount > 1
            ? `adding ${addCount} units (current: ${currentUnits})`
            : `creating more (${currentUnits}/${maxUnitsLimit})`;
        const cta = isTier4
            ? `Any portfolio above ${maxUnitsLimit} properties/units — please email us at sales@whatslandlord.com.`
            : 'Please upgrade your subscription plan.';
        throw new appError_1.AppError(`Unit creation limit reached! Your plan (${company.planName}) permits up to ${maxUnitsLimit} units, and ${noun} exceeds this limit. ${cta}`, 403, 'PLAN_LIMIT_EXCEEDED');
    }
    return { isTier4, currentUnits, extraUnitsAfter: 0 };
}
