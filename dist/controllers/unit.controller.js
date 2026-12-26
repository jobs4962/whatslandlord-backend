"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.unitController = exports.UnitController = void 0;
const client_1 = require("@prisma/client");
const bcrypt_1 = __importDefault(require("bcrypt"));
const database_1 = __importDefault(require("../config/database"));
const apiResponse_1 = require("../utils/apiResponse");
const appError_1 = require("../utils/appError");
const restoreBinFilter_1 = require("../utils/restoreBinFilter");
const permanentDeleteHelper_1 = require("../utils/permanentDeleteHelper");
const email_service_1 = require("../services/email.service");
const sms_service_1 = require("../services/sms.service");
const companyLimits_1 = require("../utils/companyLimits");
const billingAutomation_service_1 = require("../services/billingAutomation.service");
function normalizeUnitStatus(status) {
    if (!status)
        return undefined;
    if (status === 'Under Maintenance')
        return client_1.UnitStatus.UnderMaintenance;
    if (status === 'Vacant Needs Preparation')
        return client_1.UnitStatus.Vacant_Needs_Preparation;
    return status;
}
class UnitController {
    async checkLimit(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const body = req.body || {};
            const unitNumbers = Array.isArray(body.unitNumbers)
                ? body.unitNumbers.map((u) => String(u || '').trim()).filter(Boolean)
                : [];
            const count = Math.max(1, Number(body.count) || unitNumbers.length || 1);
            const propertyId = body.propertyId ? String(body.propertyId).trim() : '';
            const buildingId = body.buildingId ? String(body.buildingId).trim() : '';
            // 1. Check SaaS subscription unit limit
            const result = await (0, companyLimits_1.assertUnitLimit)(companyId, count);
            // 2. Check duplicate unit numbers inside the same submission batch
            if (unitNumbers.length > 1) {
                const seen = new Set();
                for (const num of unitNumbers) {
                    const norm = num.toLowerCase();
                    if (seen.has(norm)) {
                        throw new appError_1.AppError(`Duplicate unit number '${num}' found in your form. Please use unique unit numbers — no units were saved.`, 400, 'DUPLICATE_UNIT');
                    }
                    seen.add(norm);
                }
            }
            // 3. Check Property/Building unit capacity & DB duplicate unit numbers BEFORE creating any unit
            if (propertyId) {
                const property = await database_1.default.property.findFirst({
                    where: companyId ? { id: propertyId, companyId } : { id: propertyId },
                });
                if (!property) {
                    throw new appError_1.AppError('Property not found.', 404, 'NOT_FOUND');
                }
                const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
                const deletedUnitIds = Array.from(softDeleted.units);
                let targetBuilding = buildingId
                    ? await database_1.default.building.findFirst({
                        where: companyId ? { id: buildingId, property: { companyId } } : { id: buildingId },
                    })
                    : null;
                if (!targetBuilding) {
                    targetBuilding = await database_1.default.building.findFirst({
                        where: { propertyId },
                    });
                }
                if (targetBuilding && targetBuilding.unitsCount > 0) {
                    const currentBuildingUnits = await database_1.default.unit.count({
                        where: {
                            buildingId: targetBuilding.id,
                            ...(deletedUnitIds.length > 0 ? { id: { notIn: deletedUnitIds } } : {}),
                        },
                    });
                    if (currentBuildingUnits + count > targetBuilding.unitsCount) {
                        throw new appError_1.AppError(`Cannot add ${count} unit(s). Property '${property.name}' is restricted to a maximum of ${targetBuilding.unitsCount} units (current: ${currentBuildingUnits}). No units were saved.`, 400, 'PROPERTY_CAPACITY_REACHED');
                    }
                }
                if (unitNumbers.length > 0) {
                    const existingUnits = await database_1.default.unit.findMany({
                        where: {
                            propertyId,
                            ...(deletedUnitIds.length > 0 ? { id: { notIn: deletedUnitIds } } : {}),
                        },
                        select: { unitNumber: true },
                    });
                    const existingSet = new Set(existingUnits.map((u) => String(u.unitNumber || '').trim().toLowerCase()));
                    const dup = unitNumbers.find((n) => existingSet.has(n.toLowerCase()));
                    if (dup) {
                        throw new appError_1.AppError(`Unit '${dup}' already exists in '${property.name}'. No units were saved.`, 400, 'DUPLICATE_UNIT');
                    }
                }
            }
            return (0, apiResponse_1.sendSuccess)({ res, data: { allowed: true, count, ...result } });
        }
        catch (error) {
            next(error);
        }
    }
    async getAll(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            if (!companyId && req.user?.roleName !== 'SuperAdmin' && req.user?.role !== 'SuperAdmin') {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
            const rawUnits = await database_1.default.unit.findMany({
                where: {
                    property: {
                        status: { notIn: ['Inactive', 'Deleted'] },
                        ...(companyId ? { companyId } : {}),
                    },
                },
                include: {
                    property: true,
                    building: true,
                    tenants: {
                        include: {
                            invoices: true,
                            payments: true,
                        },
                    },
                    leases: {
                        where: { status: { in: ['Active', 'Pending_Move_In'] } },
                        orderBy: { startDate: 'desc' },
                    },
                },
            });
            const units = rawUnits.filter((u) => !softDeleted.units.has(u.id) &&
                !softDeleted.properties.has(u.propertyId) &&
                !softDeleted.inactiveProperties.has(u.propertyId));
            return (0, apiResponse_1.sendSuccess)({ res, data: units });
        }
        catch (error) {
            next(error);
        }
    }
    async getById(req, res, next) {
        try {
            const id = req.params.id;
            const companyId = req.user?.companyId;
            const unit = await database_1.default.unit.findFirst({
                where: companyId ? {
                    id,
                    property: { companyId },
                } : { id },
                include: {
                    property: true,
                    building: true,
                    tenants: {
                        include: {
                            invoices: true,
                            payments: true,
                        },
                    },
                    leases: {
                        where: { status: { in: ['Active', 'Pending_Move_In'] } },
                        orderBy: { startDate: 'desc' },
                    },
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: unit });
        }
        catch (error) {
            next(error);
        }
    }
    async create(req, res, next) {
        try {
            const { propertyId, buildingId, unitNumber, floor, bedrooms, bathrooms, squareFootage, rentAmount, securityDeposit, availabilityDate, status, isLateFeeEnabled, lateFeeType, lateFeeAmount, lateFeeGraceDays, } = req.body;
            const companyId = req.user?.companyId;
            if (companyId) {
                await (0, companyLimits_1.assertUnitLimit)(companyId, 1);
            }
            let targetPropertyId = propertyId;
            let property = null;
            if (targetPropertyId) {
                property = await database_1.default.property.findFirst({
                    where: companyId ? { id: targetPropertyId, companyId } : { id: targetPropertyId }
                });
                if (!property) {
                    throw new appError_1.AppError('Property not found.', 404, 'NOT_FOUND');
                }
            }
            else {
                property = await database_1.default.property.findFirst({
                    where: companyId ? { companyId } : {},
                });
                if (!property) {
                    throw new appError_1.AppError('Please create a property before adding units.', 404, 'NOT_FOUND');
                }
            }
            targetPropertyId = property.id;
            let finalBuildingId = buildingId;
            if (finalBuildingId) {
                const existingBuilding = await database_1.default.building.findFirst({
                    where: companyId ? {
                        id: finalBuildingId,
                        property: { companyId }
                    } : { id: finalBuildingId },
                    include: { property: true },
                });
                if (!existingBuilding) {
                    finalBuildingId = undefined;
                }
                else if (existingBuilding.unitsCount > 0) {
                    const currentUnitsCount = await database_1.default.unit.count({
                        where: { buildingId: finalBuildingId },
                    });
                    if (currentUnitsCount >= existingBuilding.unitsCount) {
                        const propName = property?.name || existingBuilding.property?.name || 'Property';
                        throw new appError_1.AppError(`Cannot add unit. Property '${propName}' is restricted to a maximum of ${existingBuilding.unitsCount} units.`, 400, 'PROPERTY_CAPACITY_REACHED');
                    }
                }
            }
            if (!finalBuildingId) {
                let building = await database_1.default.building.findFirst({
                    where: { propertyId: targetPropertyId },
                });
                if (!building) {
                    building = await database_1.default.building.create({
                        data: {
                            propertyId: targetPropertyId,
                            name: 'Main Building',
                            floors: 1,
                            unitsCount: 1,
                        },
                    });
                }
                finalBuildingId = building.id;
                if (building.unitsCount > 0) {
                    const currentUnitsCount = await database_1.default.unit.count({
                        where: { buildingId: finalBuildingId },
                    });
                    if (currentUnitsCount >= building.unitsCount) {
                        throw new appError_1.AppError(`Cannot add unit. Property '${property.name}' is restricted to a maximum of ${building.unitsCount} units.`, 400, 'PROPERTY_CAPACITY_REACHED');
                    }
                }
            }
            // Check if unit number already exists in this property
            const existingUnit = await database_1.default.unit.findFirst({
                where: {
                    propertyId: targetPropertyId,
                    unitNumber,
                },
            });
            if (existingUnit) {
                throw new appError_1.AppError(`Unit "${unitNumber}" already exists in this property.`, 400, 'DUPLICATE_UNIT');
            }
            const normalizedStatus = normalizeUnitStatus(status);
            const unit = await database_1.default.unit.create({
                data: {
                    propertyId: targetPropertyId,
                    buildingId: finalBuildingId,
                    unitNumber,
                    floor: parseInt(floor || '1'),
                    bedrooms: parseInt(bedrooms || '1'),
                    bathrooms: parseFloat(bathrooms || '1.0'),
                    squareFootage: parseFloat(squareFootage || '0'),
                    rentAmount: parseFloat(rentAmount || '0'),
                    securityDeposit: parseFloat(securityDeposit || '0'),
                    availabilityDate: new Date(availabilityDate || Date.now()),
                    status: normalizedStatus || 'Vacant',
                    isLateFeeEnabled: isLateFeeEnabled !== undefined ? Boolean(isLateFeeEnabled) : false,
                    lateFeeType: lateFeeType || 'FLAT',
                    lateFeeAmount: lateFeeAmount !== undefined && lateFeeAmount !== null && lateFeeAmount !== '' ? parseFloat(lateFeeAmount) : null,
                    lateFeeGraceDays: lateFeeGraceDays !== undefined && lateFeeGraceDays !== null && lateFeeGraceDays !== '' ? parseInt(lateFeeGraceDays) : null,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: unit });
        }
        catch (error) {
            next(error);
        }
    }
    async update(req, res, next) {
        try {
            const id = req.params.id;
            const companyId = req.user?.companyId;
            const { propertyId, buildingId, unitNumber, floor, bedrooms, bathrooms, squareFootage, rentAmount, securityDeposit, availabilityDate, status, isLateFeeEnabled, lateFeeType, lateFeeAmount, lateFeeGraceDays, } = req.body;
            if (companyId) {
                const check = await database_1.default.unit.findFirst({
                    where: {
                        id,
                        property: { companyId },
                    },
                });
                if (!check)
                    throw new appError_1.AppError('Unit not found.', 404, 'NOT_FOUND');
            }
            if (propertyId) {
                const prop = await database_1.default.property.findFirst({
                    where: companyId ? { id: propertyId, companyId } : { id: propertyId }
                });
                if (!prop)
                    throw new appError_1.AppError('Property not found.', 404, 'NOT_FOUND');
            }
            if (buildingId) {
                const build = await database_1.default.building.findFirst({
                    where: companyId ? {
                        id: buildingId,
                        property: { companyId }
                    } : { id: buildingId }
                });
                if (!build)
                    throw new appError_1.AppError('Building not found.', 404, 'NOT_FOUND');
            }
            const normalizedStatus = normalizeUnitStatus(status);
            const unit = await database_1.default.unit.update({
                where: { id },
                data: {
                    propertyId,
                    buildingId,
                    unitNumber,
                    floor: floor !== undefined ? parseInt(floor) : undefined,
                    bedrooms: bedrooms !== undefined ? parseInt(bedrooms) : undefined,
                    bathrooms: bathrooms !== undefined ? parseFloat(bathrooms) : undefined,
                    squareFootage: squareFootage !== undefined ? parseFloat(squareFootage) : undefined,
                    rentAmount: rentAmount !== undefined ? parseFloat(rentAmount) : undefined,
                    securityDeposit: securityDeposit !== undefined ? parseFloat(securityDeposit) : undefined,
                    availabilityDate: availabilityDate ? new Date(availabilityDate) : undefined,
                    status: normalizedStatus,
                    isLateFeeEnabled: isLateFeeEnabled !== undefined ? Boolean(isLateFeeEnabled) : undefined,
                    lateFeeType: lateFeeType !== undefined ? lateFeeType : undefined,
                    lateFeeAmount: lateFeeAmount !== undefined ? (lateFeeAmount === '' || lateFeeAmount === null ? null : parseFloat(lateFeeAmount)) : undefined,
                    lateFeeGraceDays: lateFeeGraceDays !== undefined ? (lateFeeGraceDays === '' || lateFeeGraceDays === null ? null : parseInt(lateFeeGraceDays)) : undefined,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: unit });
        }
        catch (error) {
            next(error);
        }
    }
    async delete(req, res, next) {
        try {
            const id = req.params.id;
            const companyId = req.user?.companyId;
            const check = await database_1.default.unit.findFirst({
                where: {
                    id,
                    ...(companyId ? { property: { companyId } } : {}),
                },
            });
            if (!check)
                throw new appError_1.AppError('Unit not found.', 404, 'NOT_FOUND');
            await database_1.default.$transaction(async (tx) => {
                await (0, permanentDeleteHelper_1.purgeUnitPermanently)(tx, id, {
                    propertyId: check?.propertyId,
                    unitNumber: check?.unitNumber,
                });
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    async assignTenant(req, res, next) {
        try {
            const id = req.params.id;
            const companyId = req.user?.companyId;
            const { tenantId } = req.body;
            if (companyId) {
                const check = await database_1.default.unit.findFirst({
                    where: {
                        id,
                        property: { companyId },
                    },
                });
                if (!check)
                    throw new appError_1.AppError('Unit not found.', 404, 'NOT_FOUND');
                if (tenantId) {
                    const tenantCheck = await database_1.default.tenant.findFirst({
                        where: { id: tenantId, companyId },
                    });
                    if (!tenantCheck)
                        throw new appError_1.AppError('Tenant not found.', 404, 'NOT_FOUND');
                }
            }
            const unit = await database_1.default.unit.update({
                where: { id },
                data: {
                    status: 'Occupied',
                    tenants: {
                        connect: { id: tenantId },
                    },
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: unit });
        }
        catch (error) {
            next(error);
        }
    }
    async bulkImport(req, res, next) {
        try {
            const { units } = req.body;
            if (!Array.isArray(units) || units.length === 0) {
                throw new appError_1.AppError('No units provided for import.', 400, 'INVALID_INPUT');
            }
            const companyId = req.user?.companyId;
            // Plan limit verification
            if (companyId) {
                await (0, companyLimits_1.assertUnitLimit)(companyId, units.length);
            }
            // Fetch all accessible properties
            const existingProperties = await database_1.default.property.findMany({
                where: {
                    status: { notIn: ['Inactive', 'Deleted'] },
                    ...(companyId ? { companyId } : {}),
                },
                include: {
                    buildings: true,
                },
            });
            if (existingProperties.length === 0) {
                throw new appError_1.AppError('No properties found. Please create or import properties first before importing units.', 400, 'NO_PROPERTIES_FOUND');
            }
            const propMapById = new Map();
            const propMapByName = new Map();
            for (const p of existingProperties) {
                propMapById.set(p.id, p);
                if (p.name) {
                    propMapByName.set(p.name.trim().toLowerCase(), p);
                }
            }
            // Existing unit keys for duplicate prevention
            const existingUnits = await database_1.default.unit.findMany({
                where: {
                    property: {
                        status: { notIn: ['Inactive', 'Deleted'] },
                        ...(companyId ? { companyId } : {}),
                    },
                },
                select: {
                    propertyId: true,
                    unitNumber: true,
                },
            });
            const existingUnitKeySet = new Set();
            for (const u of existingUnits) {
                existingUnitKeySet.add(`${u.propertyId}_${u.unitNumber.trim().toLowerCase()}`);
            }
            const importedUnits = [];
            const skippedDuplicates = [];
            await database_1.default.$transaction(async (tx) => {
                for (const item of units) {
                    if (!item.unitNumber || !String(item.unitNumber).trim())
                        continue;
                    // Resolve target property
                    let targetProp = null;
                    if (item.propertyId && propMapById.has(item.propertyId)) {
                        targetProp = propMapById.get(item.propertyId);
                    }
                    else if (item.propertyName && typeof item.propertyName === 'string') {
                        const cleanName = item.propertyName.trim().toLowerCase();
                        if (propMapByName.has(cleanName)) {
                            targetProp = propMapByName.get(cleanName);
                        }
                        else {
                            const alphaName = cleanName.replace(/[^a-z0-9]/g, '');
                            targetProp = existingProperties.find((p) => {
                                const pClean = (p.name || '').toLowerCase().trim();
                                const pAlpha = pClean.replace(/[^a-z0-9]/g, '');
                                return (pAlpha === alphaName ||
                                    cleanName.includes(pClean) ||
                                    pClean.includes(cleanName) ||
                                    (cleanName.split(/\s+/)[0] && pClean.startsWith(cleanName.split(/\s+/)[0])));
                            });
                        }
                    }
                    if (!targetProp) {
                        if (existingProperties.length === 1) {
                            targetProp = existingProperties[0];
                        }
                        else {
                            continue;
                        }
                    }
                    const unitNumStr = String(item.unitNumber).trim();
                    const unitKey = `${targetProp.id}_${unitNumStr.toLowerCase()}`;
                    if (existingUnitKeySet.has(unitKey)) {
                        skippedDuplicates.push(`${targetProp.name} - Unit ${unitNumStr}`);
                        continue;
                    }
                    existingUnitKeySet.add(unitKey);
                    // Find or create building for property
                    let buildingId = item.buildingId;
                    if (!buildingId || !targetProp.buildings.some((b) => b.id === buildingId)) {
                        let building = targetProp.buildings[0];
                        if (!building) {
                            building = await tx.building.create({
                                data: {
                                    propertyId: targetProp.id,
                                    name: `${targetProp.name} Building`,
                                    floors: Math.max(1, Number(item.floor || 1)),
                                    unitsCount: 1,
                                },
                            });
                            targetProp.buildings.push(building);
                        }
                        buildingId = building.id;
                    }
                    const floor = Math.max(1, parseInt(item.floor || '1', 10) || 1);
                    const bedrooms = Math.max(0, parseInt(item.bedrooms || '1', 10) || 1);
                    const bathrooms = Math.max(0.5, parseFloat(item.bathrooms || '1.0') || 1.0);
                    const squareFootage = Math.max(0, parseFloat(item.squareFootage || '0') || 0);
                    const rentAmount = Math.max(0, parseFloat(item.rentAmount || '0') || 0);
                    const securityDeposit = item.securityDeposit !== undefined && item.securityDeposit !== null && !isNaN(Number(item.securityDeposit))
                        ? Number(item.securityDeposit)
                        : rentAmount;
                    const isOccupied = item.status === 'Occupied' || Boolean(item.tenantFirstName);
                    const unitStatus = isOccupied ? 'Occupied' : 'Vacant';
                    const createdUnit = await tx.unit.create({
                        data: {
                            propertyId: targetProp.id,
                            buildingId,
                            unitNumber: unitNumStr,
                            floor,
                            bedrooms,
                            bathrooms,
                            squareFootage,
                            rentAmount,
                            securityDeposit,
                            status: unitStatus,
                            availabilityDate: new Date(),
                        },
                    });
                    // If Occupied with resident details, auto-create Tenant, Lease & Opening Balance Invoice
                    if (isOccupied && item.tenantFirstName) {
                        const tenantFirstName = String(item.tenantFirstName || '').trim();
                        const tenantLastName = String(item.tenantLastName || '').trim() || 'Resident';
                        const tenantFullName = `${tenantFirstName} ${tenantLastName}`.trim();
                        const tenantEmail = String(item.tenantEmail ||
                            `${tenantFirstName.toLowerCase()}.${unitNumStr.toLowerCase()}.${Date.now()}@tenantportal.com`).trim();
                        const tenantPhone = String(item.tenantPhone || '555-0100').trim();
                        let tenant = await tx.tenant.findFirst({
                            where: { email: tenantEmail },
                        });
                        if (!tenant) {
                            tenant = await tx.tenant.create({
                                data: {
                                    firstName: tenantFirstName,
                                    lastName: tenantLastName,
                                    email: tenantEmail,
                                    phone: tenantPhone,
                                    status: 'Active',
                                    unitId: createdUnit.id,
                                    companyId,
                                },
                            });
                        }
                        else {
                            tenant = await tx.tenant.update({
                                where: { id: tenant.id },
                                data: {
                                    unitId: createdUnit.id,
                                    status: 'Active',
                                },
                            });
                        }
                        // Create Active Lease starting from Move-In Date
                        const startDate = item.moveInDate && !isNaN(new Date(item.moveInDate).getTime())
                            ? new Date(item.moveInDate)
                            : new Date();
                        const endDate = new Date(startDate);
                        endDate.setFullYear(endDate.getFullYear() + 1);
                        const createdLease = await tx.lease.create({
                            data: {
                                tenantId: tenant.id,
                                propertyId: targetProp.id,
                                unitId: createdUnit.id,
                                startDate,
                                endDate,
                                rentAmount,
                                depositAmount: securityDeposit,
                                status: 'Active',
                                companyId,
                            },
                        });
                        // Determine past months from invoiceStartDate (or moveInDate)
                        const startInvoiceDateStr = String(item.invoiceStartDate || item.moveInDate || '').trim();
                        const getPastMonthsList = (dateStr) => {
                            if (!dateStr)
                                return [];
                            const start = (0, billingAutomation_service_1.parseDateUTC)(dateStr);
                            if (!start || isNaN(start.getTime()))
                                return [];
                            const nowNY = (0, billingAutomation_service_1.getNewYorkDate)();
                            let curYear = start.getUTCFullYear();
                            let curMonth = start.getUTCMonth();
                            const startDay = start.getUTCDate();
                            const endYear = nowNY.getUTCFullYear();
                            const endMonth = nowNY.getUTCMonth();
                            if (curYear > endYear || (curYear === endYear && curMonth > endMonth)) {
                                return [];
                            }
                            const months = [];
                            let isFirst = true;
                            while (curYear < endYear || (curYear === endYear && curMonth <= endMonth)) {
                                const d = new Date(Date.UTC(curYear, curMonth, 1));
                                const id = `${curYear}-${String(curMonth + 1).padStart(2, '0')}`;
                                const label = d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
                                const dueDate = isFirst
                                    ? `${id}-${String(startDay).padStart(2, '0')}`
                                    : `${id}-01`;
                                const proration = isFirst
                                    ? (0, billingAutomation_service_1.calculateProratedFirstMonthRent)(rentAmount, start)
                                    : { amount: rentAmount, isProrated: false, daysInMonth: 0, remainingDays: 0 };
                                months.push({
                                    id,
                                    label,
                                    dueDate,
                                    monthDate: isFirst ? start : d,
                                    monthRent: proration.amount,
                                    isProrated: proration.isProrated,
                                    daysInMonth: proration.daysInMonth,
                                    remainingDays: proration.remainingDays,
                                });
                                isFirst = false;
                                curMonth++;
                                if (curMonth > 11) {
                                    curMonth = 0;
                                    curYear++;
                                }
                            }
                            return months;
                        };
                        const pastMonths = getPastMonthsList(startInvoiceDateStr);
                        const pastRentStatus = String(item.pastRentStatus || 'All Paid').trim().toLowerCase();
                        const includeLateFee = Boolean(item.includeLateFee);
                        let outstandingBalance = Number(item.outstandingBalance || 0);
                        if (isNaN(outstandingBalance) || outstandingBalance < 0) {
                            outstandingBalance = 0;
                        }
                        if (pastMonths.length > 0) {
                            const totalPastRent = pastMonths.reduce((sum, m) => sum + m.monthRent, 0);
                            if (pastRentStatus.includes('unpaid')) {
                                // All months unpaid / overdue
                                for (const m of pastMonths) {
                                    const lateFee = includeLateFee ? 50 : 0;
                                    const totalAmt = m.monthRent + lateFee;
                                    const lineItems = [
                                        {
                                            description: m.isProrated
                                                ? `Prorated Rent Charge - ${m.label} (${m.remainingDays}/${m.daysInMonth} days)`
                                                : `Monthly Rent Charge - ${m.label}`,
                                            amount: m.monthRent,
                                        },
                                    ];
                                    if (lateFee > 0) {
                                        lineItems.push({
                                            description: 'Overdue Late Fee Charge (10-Day Policy)',
                                            amount: lateFee,
                                        });
                                    }
                                    await tx.invoice.create({
                                        data: {
                                            tenantId: tenant.id,
                                            tenantName: tenantFullName,
                                            propertyId: targetProp.id,
                                            propertyName: targetProp.name,
                                            unitNumber: unitNumStr,
                                            dueDate: m.dueDate,
                                            amount: totalAmt,
                                            paidAmount: 0,
                                            balance: totalAmt,
                                            status: 'Overdue',
                                            lineItems: JSON.stringify(lineItems),
                                            companyId,
                                        },
                                    });
                                }
                            }
                            else if (pastRentStatus === 'all paid' ||
                                (outstandingBalance === 0 &&
                                    !pastRentStatus.includes('unpaid') &&
                                    !pastRentStatus.includes('partial') &&
                                    !pastRentStatus.includes('custom'))) {
                                // All months fully paid with receipts
                                for (const m of pastMonths) {
                                    const lineItems = [
                                        {
                                            description: m.isProrated
                                                ? `Prorated Rent Charge - ${m.label} (${m.remainingDays}/${m.daysInMonth} days)`
                                                : `Monthly Rent Charge - ${m.label}`,
                                            amount: m.monthRent,
                                        },
                                    ];
                                    await tx.invoice.create({
                                        data: {
                                            tenantId: tenant.id,
                                            tenantName: tenantFullName,
                                            propertyId: targetProp.id,
                                            propertyName: targetProp.name,
                                            unitNumber: unitNumStr,
                                            dueDate: m.dueDate,
                                            amount: m.monthRent,
                                            paidAmount: m.monthRent,
                                            balance: 0,
                                            status: 'Paid',
                                            lineItems: JSON.stringify(lineItems),
                                            companyId,
                                        },
                                    });
                                    await tx.rentPayment.create({
                                        data: {
                                            tenantId: tenant.id,
                                            propertyId: targetProp.id,
                                            unitId: createdUnit.id,
                                            leaseId: createdLease.id,
                                            amount: m.monthRent,
                                            dueDate: m.monthDate,
                                            paidDate: m.monthDate,
                                            status: 'Paid',
                                            paymentMethod: 'Offline',
                                            referenceNumber: `RCP-BULK-${Math.floor(100000 + Math.random() * 900000)}`,
                                            createdBy: 'Manager',
                                            companyId,
                                        },
                                    });
                                }
                            }
                            else {
                                // Partial / Custom allocation (FIFO: oldest months paid first, recent months due)
                                let remainingPaidPool = Math.max(0, totalPastRent - outstandingBalance);
                                const excessDebt = Math.max(0, outstandingBalance - totalPastRent);
                                for (let i = 0; i < pastMonths.length; i++) {
                                    const m = pastMonths[i];
                                    const isLastMonth = i === pastMonths.length - 1;
                                    const monthBaseRent = m.monthRent;
                                    if (remainingPaidPool >= monthBaseRent) {
                                        // Fully paid month
                                        remainingPaidPool -= monthBaseRent;
                                        const lineItems = [
                                            {
                                                description: m.isProrated
                                                    ? `Prorated Rent Charge - ${m.label} (${m.remainingDays}/${m.daysInMonth} days)`
                                                    : `Monthly Rent Charge - ${m.label}`,
                                                amount: monthBaseRent,
                                            },
                                        ];
                                        await tx.invoice.create({
                                            data: {
                                                tenantId: tenant.id,
                                                tenantName: tenantFullName,
                                                propertyId: targetProp.id,
                                                propertyName: targetProp.name,
                                                unitNumber: unitNumStr,
                                                dueDate: m.dueDate,
                                                amount: monthBaseRent,
                                                paidAmount: monthBaseRent,
                                                balance: 0,
                                                status: 'Paid',
                                                lineItems: JSON.stringify(lineItems),
                                                companyId,
                                            },
                                        });
                                        await tx.rentPayment.create({
                                            data: {
                                                tenantId: tenant.id,
                                                propertyId: targetProp.id,
                                                unitId: createdUnit.id,
                                                leaseId: createdLease.id,
                                                amount: monthBaseRent,
                                                dueDate: m.monthDate,
                                                paidDate: m.monthDate,
                                                status: 'Paid',
                                                paymentMethod: 'Offline',
                                                referenceNumber: `RCP-BULK-${Math.floor(100000 + Math.random() * 900000)}`,
                                                createdBy: 'Manager',
                                                companyId,
                                            },
                                        });
                                    }
                                    else if (remainingPaidPool > 0) {
                                        // Partially paid month
                                        const monthPaid = remainingPaidPool;
                                        remainingPaidPool = 0;
                                        const lateFee = includeLateFee ? 50 : 0;
                                        let totalAmt = monthBaseRent + lateFee;
                                        if (isLastMonth && excessDebt > 0) {
                                            totalAmt += excessDebt;
                                        }
                                        const monthBal = totalAmt - monthPaid;
                                        const lineItems = [
                                            {
                                                description: m.isProrated
                                                    ? `Prorated Rent Charge - ${m.label} (${m.remainingDays}/${m.daysInMonth} days)`
                                                    : `Monthly Rent Charge - ${m.label}`,
                                                amount: monthBaseRent,
                                            },
                                        ];
                                        if (lateFee > 0) {
                                            lineItems.push({
                                                description: 'Overdue Late Fee Charge (10-Day Policy)',
                                                amount: lateFee,
                                            });
                                        }
                                        if (isLastMonth && excessDebt > 0) {
                                            lineItems.push({
                                                description: 'Historical Opening Balance Dues',
                                                amount: excessDebt,
                                            });
                                        }
                                        await tx.invoice.create({
                                            data: {
                                                tenantId: tenant.id,
                                                tenantName: tenantFullName,
                                                propertyId: targetProp.id,
                                                propertyName: targetProp.name,
                                                unitNumber: unitNumStr,
                                                dueDate: m.dueDate,
                                                amount: totalAmt,
                                                paidAmount: monthPaid,
                                                balance: monthBal,
                                                status: 'Partially Paid',
                                                lineItems: JSON.stringify(lineItems),
                                                companyId,
                                            },
                                        });
                                        await tx.rentPayment.create({
                                            data: {
                                                tenantId: tenant.id,
                                                propertyId: targetProp.id,
                                                unitId: createdUnit.id,
                                                leaseId: createdLease.id,
                                                amount: monthPaid,
                                                dueDate: m.monthDate,
                                                paidDate: m.monthDate,
                                                status: 'PartiallyPaid',
                                                paymentMethod: 'Offline_Partial',
                                                referenceNumber: `RCP-PARTIAL-${Math.floor(100000 + Math.random() * 900000)}`,
                                                createdBy: 'Manager',
                                                companyId,
                                            },
                                        });
                                    }
                                    else {
                                        // Fully overdue month
                                        const lateFee = includeLateFee ? 50 : 0;
                                        let totalAmt = monthBaseRent + lateFee;
                                        if (isLastMonth && excessDebt > 0) {
                                            totalAmt += excessDebt;
                                        }
                                        const lineItems = [
                                            {
                                                description: m.isProrated
                                                    ? `Prorated Rent Charge - ${m.label} (${m.remainingDays}/${m.daysInMonth} days)`
                                                    : `Monthly Rent Charge - ${m.label}`,
                                                amount: monthBaseRent,
                                            },
                                        ];
                                        if (lateFee > 0) {
                                            lineItems.push({
                                                description: 'Overdue Late Fee Charge (10-Day Policy)',
                                                amount: lateFee,
                                            });
                                        }
                                        if (isLastMonth && excessDebt > 0) {
                                            lineItems.push({
                                                description: 'Historical Opening Balance Dues',
                                                amount: excessDebt,
                                            });
                                        }
                                        await tx.invoice.create({
                                            data: {
                                                tenantId: tenant.id,
                                                tenantName: tenantFullName,
                                                propertyId: targetProp.id,
                                                propertyName: targetProp.name,
                                                unitNumber: unitNumStr,
                                                dueDate: m.dueDate,
                                                amount: totalAmt,
                                                paidAmount: 0,
                                                balance: totalAmt,
                                                status: 'Overdue',
                                                lineItems: JSON.stringify(lineItems),
                                                companyId,
                                            },
                                        });
                                    }
                                }
                            }
                        }
                        else if (outstandingBalance > 0) {
                            // No past months (e.g. current or future date), but has opening balance
                            const invoiceDueDate = item.invoiceStartDate && !isNaN(new Date(item.invoiceStartDate).getTime())
                                ? new Date(item.invoiceStartDate).toISOString().split('T')[0]
                                : new Date().toISOString().split('T')[0];
                            const lineItems = [
                                { description: 'Opening Balance / Previous Dues', amount: outstandingBalance },
                            ];
                            if (includeLateFee) {
                                lineItems.push({ description: 'Historical Late Fee Applied ($50)', amount: 50 });
                            }
                            await tx.invoice.create({
                                data: {
                                    tenantId: tenant.id,
                                    tenantName: tenantFullName,
                                    propertyId: targetProp.id,
                                    propertyName: targetProp.name,
                                    unitNumber: unitNumStr,
                                    dueDate: invoiceDueDate,
                                    amount: outstandingBalance + (includeLateFee ? 50 : 0),
                                    paidAmount: 0,
                                    balance: outstandingBalance + (includeLateFee ? 50 : 0),
                                    status: 'Overdue',
                                    lineItems: JSON.stringify(lineItems),
                                    companyId,
                                },
                            });
                        }
                    }
                    // Increment unitsCount (and occupiedUnits if Occupied) on Property
                    await tx.property.update({
                        where: { id: targetProp.id },
                        data: {
                            unitsCount: { increment: 1 },
                            ...(isOccupied ? { occupiedUnits: { increment: 1 } } : {}),
                        },
                    });
                    // Increment unitsCount on Building
                    await tx.building.update({
                        where: { id: buildingId },
                        data: {
                            unitsCount: { increment: 1 },
                        },
                    });
                    // Recalculate occupancyRate on Property for BOTH Vacant and Occupied units
                    const updatedP = await tx.property.findUnique({
                        where: { id: targetProp.id },
                        select: { unitsCount: true, occupiedUnits: true },
                    });
                    if (updatedP && updatedP.unitsCount > 0) {
                        const rate = Math.round(((updatedP.occupiedUnits || 0) / updatedP.unitsCount) * 100);
                        await tx.property.update({
                            where: { id: targetProp.id },
                            data: { occupancyRate: rate },
                        });
                    }
                    importedUnits.push(createdUnit);
                }
            }, {
                maxWait: 20000,
                timeout: 120000,
            });
            const importedOcc = importedUnits.filter((u) => u.status === 'Occupied').length;
            const importedVac = importedUnits.filter((u) => u.status === 'Vacant').length;
            const totalProcessed = units.length;
            const overallOccupancyRate = importedUnits.length > 0 ? Math.round((importedOcc / importedUnits.length) * 100) : 0;
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    count: importedUnits.length,
                    units: importedUnits,
                    skippedDuplicates,
                    totalProcessed,
                    importedOccupied: importedOcc,
                    importedVacant: importedVac,
                    occupancyRate: overallOccupancyRate,
                    skippedCount: skippedDuplicates.length,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * Atomic 1-call creation for an Occupied unit + Tenant + Lease + Monthly Invoices/Payments.
     * Rolls back completely if any step fails so partial Occupied units are never created.
     */
    async createOccupied(req, res, next) {
        try {
            const { unit = {}, tenant = {}, billingEntries = [] } = req.body || {};
            const companyId = req.user?.companyId;
            if (!unit.unitNumber || !String(unit.unitNumber).trim()) {
                throw new appError_1.AppError('Unit Number is required.', 400, 'VALIDATION_ERROR');
            }
            if (!tenant.firstName || !String(tenant.firstName).trim() || !tenant.lastName || !String(tenant.lastName).trim()) {
                throw new appError_1.AppError('Resident first and last name are required.', 400, 'VALIDATION_ERROR');
            }
            if (companyId) {
                await (0, companyLimits_1.assertUnitLimit)(companyId, 1);
            }
            let targetPropertyId = unit.propertyId;
            let property = null;
            if (targetPropertyId) {
                property = await database_1.default.property.findFirst({
                    where: companyId ? { id: targetPropertyId, companyId } : { id: targetPropertyId },
                });
                if (!property) {
                    throw new appError_1.AppError('Property not found.', 404, 'NOT_FOUND');
                }
            }
            else {
                property = await database_1.default.property.findFirst({
                    where: companyId ? { companyId } : {},
                });
                if (!property) {
                    throw new appError_1.AppError('Please create a property before adding units.', 404, 'NOT_FOUND');
                }
            }
            targetPropertyId = property.id;
            const unitNumTrimmed = String(unit.unitNumber).trim();
            let finalBuildingId = unit.buildingId;
            if (finalBuildingId) {
                const existingBuilding = await database_1.default.building.findFirst({
                    where: companyId ? { id: finalBuildingId, property: { companyId } } : { id: finalBuildingId },
                    include: { property: true },
                });
                if (!existingBuilding) {
                    finalBuildingId = undefined;
                }
                else if (existingBuilding.unitsCount > 0) {
                    const currentUnitsCount = await database_1.default.unit.count({ where: { buildingId: finalBuildingId } });
                    if (currentUnitsCount >= existingBuilding.unitsCount) {
                        const propName = property?.name || existingBuilding.property?.name || 'Property';
                        throw new appError_1.AppError(`Cannot add unit. Property '${propName}' is restricted to a maximum of ${existingBuilding.unitsCount} units.`, 400, 'PROPERTY_CAPACITY_REACHED');
                    }
                }
            }
            if (!finalBuildingId) {
                let building = await database_1.default.building.findFirst({ where: { propertyId: targetPropertyId } });
                if (!building) {
                    building = await database_1.default.building.create({
                        data: {
                            propertyId: targetPropertyId,
                            name: 'Main Building',
                            floors: 1,
                            unitsCount: 1,
                        },
                    });
                }
                finalBuildingId = building.id;
                if (building.unitsCount > 0) {
                    const currentUnitsCount = await database_1.default.unit.count({ where: { buildingId: finalBuildingId } });
                    if (currentUnitsCount >= building.unitsCount) {
                        throw new appError_1.AppError(`Cannot add unit. Property '${property.name}' is restricted to a maximum of ${building.unitsCount} units.`, 400, 'PROPERTY_CAPACITY_REACHED');
                    }
                }
            }
            const existingUnit = await database_1.default.unit.findFirst({
                where: { propertyId: targetPropertyId, unitNumber: unitNumTrimmed },
            });
            if (existingUnit) {
                throw new appError_1.AppError(`Unit "${unitNumTrimmed}" already exists in this property.`, 400, 'DUPLICATE_UNIT');
            }
            const normEmail = tenant.email ? String(tenant.email).toLowerCase().trim() : '';
            const rawPassword = tenant.password ? String(tenant.password).trim() : '';
            const passwordHash = rawPassword ? await bcrypt_1.default.hash(rawPassword, 10) : null;
            let existingTenant = null;
            let existingUser = null;
            if (normEmail) {
                existingTenant = await database_1.default.tenant.findFirst({ where: { email: normEmail } });
                existingUser = await database_1.default.user.findFirst({ where: { email: normEmail } });
                if (!existingTenant && existingUser) {
                    const [activeCompany, activeOwner] = await Promise.all([
                        database_1.default.company.findFirst({ where: { email: normEmail } }),
                        database_1.default.owner.findFirst({ where: { email: normEmail } }),
                    ]);
                    if (activeCompany || activeOwner) {
                        throw new appError_1.AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL');
                    }
                }
            }
            const result = await database_1.default.$transaction(async (tx) => {
                const createdUnit = await tx.unit.create({
                    data: {
                        propertyId: targetPropertyId,
                        buildingId: finalBuildingId,
                        unitNumber: unitNumTrimmed,
                        floor: parseInt(String(unit.floor || '1')),
                        bedrooms: parseInt(String(unit.bedrooms || '1')),
                        bathrooms: parseFloat(String(unit.bathrooms || '1.0')),
                        squareFootage: parseFloat(String(unit.squareFootage || '0')),
                        rentAmount: parseFloat(String(unit.rentAmount || '0')),
                        securityDeposit: parseFloat(String(unit.securityDeposit || '0')),
                        availabilityDate: new Date(unit.availabilityDate || Date.now()),
                        status: unit.status || 'Occupied',
                        isLateFeeEnabled: unit.isLateFeeEnabled !== undefined ? Boolean(unit.isLateFeeEnabled) : false,
                        lateFeeType: unit.lateFeeType || 'FLAT',
                        lateFeeAmount: unit.lateFeeAmount !== undefined && unit.lateFeeAmount !== null && unit.lateFeeAmount !== '' ? parseFloat(String(unit.lateFeeAmount)) : null,
                        lateFeeGraceDays: unit.lateFeeGraceDays !== undefined && unit.lateFeeGraceDays !== null && unit.lateFeeGraceDays !== '' ? parseInt(String(unit.lateFeeGraceDays)) : null,
                    },
                });
                const tenantData = {
                    firstName: String(tenant.firstName).trim(),
                    lastName: String(tenant.lastName).trim(),
                    email: normEmail || null,
                    phone: tenant.phone || null,
                    unitId: createdUnit.id,
                    status: 'Active',
                    companyId,
                    dob: tenant.dob || null,
                    nationality: tenant.nationality || tenant.gender || null,
                    idType: tenant.idType || null,
                    idNumber: tenant.idNumber || null,
                    emergencyName: tenant.emergencyName || null,
                    emergencyRelationship: tenant.emergencyRelationship || null,
                    emergencyPhone: tenant.emergencyPhone || null,
                    employer: tenant.employer || null,
                    position: tenant.position || null,
                    monthlyIncome: tenant.monthlyIncome ? Number(tenant.monthlyIncome) : null,
                    employmentStatus: tenant.employmentStatus || null,
                    currentAddress: tenant.currentAddress || null,
                    preferredName: tenant.preferredName || null,
                    altPhone: tenant.altPhone || null,
                    moveInDate: tenant.moveInDate || null,
                    invoiceStartDate: tenant.invoiceStartDate || tenant.moveInDate || null,
                    gender: tenant.gender || null,
                    previousBalance: tenant.previousBalance !== undefined && tenant.previousBalance !== '' ? Number(tenant.previousBalance) : 0,
                    openingBalance: tenant.openingBalance !== undefined && tenant.openingBalance !== '' ? Number(tenant.openingBalance) : (tenant.previousBalance ? Number(tenant.previousBalance) : 0),
                };
                let savedTenant;
                if (existingTenant) {
                    savedTenant = await tx.tenant.update({
                        where: { id: existingTenant.id },
                        data: tenantData,
                    });
                }
                else {
                    if (existingUser && normEmail) {
                        await tx.user.deleteMany({ where: { email: normEmail } });
                    }
                    savedTenant = await tx.tenant.create({
                        data: tenantData,
                    });
                    if (passwordHash && normEmail) {
                        let role = await tx.role.findFirst({ where: { name: 'Tenant' } });
                        if (!role) {
                            role = await tx.role.create({ data: { name: 'Tenant', description: 'Tenant role' } });
                        }
                        await tx.user.create({
                            data: {
                                email: normEmail,
                                passwordHash,
                                firstName: tenantData.firstName || 'Tenant',
                                lastName: tenantData.lastName || 'User',
                                phone: tenantData.phone || null,
                                roleId: role.id,
                                companyId,
                            },
                        });
                    }
                }
                const startDate = tenant.moveInDate && !isNaN(new Date(tenant.moveInDate).getTime())
                    ? new Date(tenant.moveInDate)
                    : new Date();
                const endDate = new Date(startDate);
                endDate.setFullYear(endDate.getFullYear() + 1);
                const createdLease = await tx.lease.create({
                    data: {
                        tenantId: savedTenant.id,
                        propertyId: targetPropertyId,
                        unitId: createdUnit.id,
                        startDate,
                        endDate,
                        rentAmount: parseFloat(String(unit.rentAmount || '0')),
                        depositAmount: parseFloat(String(unit.securityDeposit || '0')),
                        status: 'Active',
                        companyId,
                    },
                });
                const tenantFullName = `${tenantData.firstName} ${tenantData.lastName}`.trim();
                const entries = Array.isArray(billingEntries) ? billingEntries : [];
                for (const entry of entries) {
                    const invAmount = Number(entry.amount || 0);
                    const paidAmt = Number(entry.paidAmount || 0);
                    const balAmt = entry.balance !== undefined ? Number(entry.balance) : Math.max(0, invAmount - paidAmt);
                    const dueStr = entry.dueDate ? String(entry.dueDate).split('T')[0] : new Date().toISOString().split('T')[0];
                    await tx.invoice.create({
                        data: {
                            tenantId: savedTenant.id,
                            tenantName: tenantFullName,
                            propertyId: targetPropertyId,
                            propertyName: property.name || unit.propertyName || 'Property',
                            unitNumber: unitNumTrimmed,
                            dueDate: dueStr,
                            amount: invAmount,
                            paidAmount: paidAmt,
                            balance: balAmt,
                            status: entry.status || (paidAmt >= invAmount ? 'Paid' : paidAmt > 0 ? 'Partially Paid' : 'Overdue'),
                            lineItems: JSON.stringify(entry.lineItems || []),
                            companyId,
                        },
                    });
                    if (paidAmt > 0) {
                        const dueDt = new Date(dueStr);
                        const safeDt = isNaN(dueDt.getTime()) ? new Date() : dueDt;
                        await tx.rentPayment.create({
                            data: {
                                tenantId: savedTenant.id,
                                propertyId: targetPropertyId,
                                unitId: createdUnit.id,
                                leaseId: createdLease.id,
                                amount: paidAmt,
                                dueDate: safeDt,
                                paidDate: safeDt,
                                status: entry.paymentStatus || (entry.status === 'Partially Paid' ? 'PartiallyPaid' : 'Paid'),
                                paymentMethod: entry.paymentMethod || (entry.status === 'Partially Paid' ? 'Offline_Partial' : 'Offline'),
                                referenceNumber: `RCP-OCCUPIED-${Math.floor(100000 + Math.random() * 900000)}`,
                                createdBy: 'Manager',
                                companyId,
                            },
                        });
                    }
                }
                return { unit: createdUnit, tenant: savedTenant, lease: createdLease };
            }, { timeout: 20000 });
            if (companyId && normEmail && !existingTenant) {
                email_service_1.emailService.sendTenantWelcomeEmail(companyId, result.tenant, rawPassword).catch((err) => {
                    console.error('[CreateOccupied Email Trigger] Error:', err);
                });
            }
            if (companyId && !existingTenant && result.tenant?.phone) {
                sms_service_1.smsService.sendTenantWelcomeSms(companyId, result.tenant, rawPassword).catch((err) => {
                    console.error('[CreateOccupied SMS Trigger] Error:', err);
                });
            }
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: result });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.UnitController = UnitController;
exports.unitController = new UnitController();
