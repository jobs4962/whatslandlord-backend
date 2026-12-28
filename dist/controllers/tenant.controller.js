"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.tenantController = exports.TenantController = void 0;
const database_js_1 = __importDefault(require("../config/database.js"));
const apiResponse_js_1 = require("../utils/apiResponse.js");
const appError_js_1 = require("../utils/appError.js");
const bcrypt_1 = __importDefault(require("bcrypt"));
const cloudinary_js_1 = __importDefault(require("../config/cloudinary.js"));
const companyHelper_js_1 = require("../utils/companyHelper.js");
const roleHelper_js_1 = require("../utils/roleHelper.js");
const email_service_1 = require("../services/email.service");
const sms_service_1 = require("../services/sms.service");
const smsConsentHelper_1 = require("../utils/smsConsentHelper");
const restoreBinFilter_js_1 = require("../utils/restoreBinFilter.js");
const permanentDeleteHelper_js_1 = require("../utils/permanentDeleteHelper.js");
class TenantController {
    async getAll(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            if (!companyId && req.user?.roleName !== 'SuperAdmin' && req.user?.role !== 'SuperAdmin') {
                return (0, apiResponse_js_1.sendSuccess)({ res, data: [] });
            }
            const softDeleted = await (0, restoreBinFilter_js_1.getSoftDeletedSets)(companyId);
            const rawTenants = await database_js_1.default.tenant.findMany({
                where: {
                    ...(companyId ? { companyId } : {}),
                    status: { not: 'Inactive' },
                },
                include: {
                    unit: {
                        include: {
                            property: true,
                        },
                    },
                    screeningReports: true,
                    invoices: true,
                    leases: {
                        where: { status: 'Active' },
                        select: { id: true, unitId: true, propertyId: true, status: true },
                    },
                },
            });
            const calcBalanceDue = (invs) => Number(invs
                .reduce((sum, inv) => {
                const st = String(inv?.status || '').toLowerCase().trim();
                if (['paid', 'fully paid', 'fullypaid', 'cancelled', 'void', 'draft'].includes(st)) {
                    return sum;
                }
                const bal = inv.balance !== null && inv.balance !== undefined
                    ? Number(inv.balance)
                    : Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
                return sum + Math.max(0, bal);
            }, 0)
                .toFixed(2));
            const tenants = rawTenants
                .filter((t) => !softDeleted.tenants.has(t.id))
                .map((t) => {
                const propId = t.unit?.propertyId || t.unit?.property?.id || null;
                const propStatus = String(t.unit?.property?.status || '');
                const isPropInvalid = (propId && (softDeleted.properties.has(propId) || softDeleted.inactiveProperties.has(propId))) ||
                    propStatus === 'Deleted' ||
                    propStatus === 'Inactive';
                const isUnitInvalid = !t.unitId ||
                    !t.unit ||
                    softDeleted.units.has(t.unitId) ||
                    String(t.unit?.status || '') === 'Deleted' ||
                    (0, restoreBinFilter_js_1.isDeletedUnitRecord)(softDeleted, propId, t.unit?.unitNumber) ||
                    Boolean(isPropInvalid);
                const activeLeases = (t.leases || []).filter((l) => l.status === 'Active' &&
                    !softDeleted.leases.has(l.id) &&
                    (!l.propertyId || (!softDeleted.properties.has(l.propertyId) && !softDeleted.inactiveProperties.has(l.propertyId))) &&
                    (!l.unitId || !softDeleted.units.has(l.unitId)));
                const hasActiveUnit = Boolean(!isUnitInvalid);
                const hasActiveLease = activeLeases.length > 0;
                const canCreateInvoice = Boolean(String(t.status || '') === 'Active' && hasActiveUnit && hasActiveLease);
                const filteredInvoices = (t.invoices || []).filter((inv) => {
                    if (softDeleted.invoices.has(inv.id))
                        return false;
                    if (inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId)))
                        return false;
                    if ((0, restoreBinFilter_js_1.isDeletedUnitRecord)(softDeleted, inv.propertyId, inv.unitNumber))
                        return false;
                    return true;
                });
                return {
                    ...t,
                    unitId: isUnitInvalid ? null : t.unitId,
                    unit: isUnitInvalid ? null : t.unit,
                    leases: activeLeases,
                    hasActiveLease,
                    canCreateInvoice,
                    invoices: filteredInvoices,
                    balanceDue: calcBalanceDue(filteredInvoices),
                };
            });
            return (0, apiResponse_js_1.sendSuccess)({ res, data: tenants });
        }
        catch (error) {
            next(error);
        }
    }
    async create(req, res, next) {
        try {
            const { firstName, lastName, email, phone, unitId, status, password, dob, nationality, idType, idNumber, emergencyName, emergencyRelationship, emergencyPhone, employer, position, monthlyIncome, employmentStatus, currentAddress, preferredName, altPhone, moveInDate, invoiceStartDate, gender, previousBalance, openingBalance, } = req.body;
            const companyId = await (0, companyHelper_js_1.getManagerCompanyId)(req, req.body.companyId || req.user?.companyId);
            const file = req.file;
            let imageUrl = null;
            if (file) {
                try {
                    imageUrl = await new Promise((resolve, reject) => {
                        const uploadStream = cloudinary_js_1.default.uploader.upload_stream({ folder: 'talent' }, (error, result) => {
                            if (error)
                                return reject(error);
                            resolve(result?.secure_url || '');
                        });
                        uploadStream.end(file.buffer);
                    });
                }
                catch (err) {
                    console.error('Cloudinary tenant photo upload failed:', err);
                }
            }
            if (email) {
                const normEmail = email.trim().toLowerCase();
                const existingTenant = await database_js_1.default.tenant.findFirst({ where: { email: normEmail } });
                if (existingTenant) {
                    const updatedTenant = await database_js_1.default.tenant.update({
                        where: { id: existingTenant.id },
                        data: {
                            unitId: unitId || existingTenant.unitId,
                            firstName: firstName || existingTenant.firstName,
                            lastName: lastName || existingTenant.lastName,
                            phone: phone || existingTenant.phone,
                            status: 'Active',
                            dob: dob || existingTenant.dob,
                            nationality: nationality || existingTenant.nationality,
                            idType: idType || existingTenant.idType,
                            idNumber: idNumber || existingTenant.idNumber,
                            emergencyName: emergencyName || existingTenant.emergencyName,
                            emergencyRelationship: emergencyRelationship || existingTenant.emergencyRelationship,
                            emergencyPhone: emergencyPhone || existingTenant.emergencyPhone,
                            employer: employer || existingTenant.employer,
                            position: position || existingTenant.position,
                            monthlyIncome: monthlyIncome ? Number(monthlyIncome) : existingTenant.monthlyIncome,
                            employmentStatus: employmentStatus || existingTenant.employmentStatus,
                            currentAddress: currentAddress || existingTenant.currentAddress,
                            preferredName: preferredName || existingTenant.preferredName,
                            altPhone: altPhone || existingTenant.altPhone,
                            moveInDate: moveInDate || existingTenant.moveInDate,
                            invoiceStartDate: invoiceStartDate || existingTenant.invoiceStartDate,
                            gender: gender || existingTenant.gender,
                            previousBalance: previousBalance !== undefined ? (previousBalance ? Number(previousBalance) : 0) : existingTenant.previousBalance,
                            openingBalance: openingBalance !== undefined ? (openingBalance ? Number(openingBalance) : 0) : existingTenant.openingBalance,
                        },
                    });
                    return (0, apiResponse_js_1.sendSuccess)({ res, statusCode: 200, data: updatedTenant });
                }
                const existingUser = await database_js_1.default.user.findFirst({ where: { email: normEmail } });
                if (existingUser) {
                    const activeCompany = await database_js_1.default.company.findFirst({ where: { email: normEmail } });
                    const activeOwner = await database_js_1.default.owner.findFirst({ where: { email: normEmail } });
                    if (activeCompany || activeOwner) {
                        throw new appError_js_1.AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL');
                    }
                    else {
                        // Remove orphaned user record to allow fresh tenant creation
                        await database_js_1.default.user.deleteMany({ where: { email: normEmail } });
                    }
                }
            }
            if (unitId && companyId) {
                const unit = await database_js_1.default.unit.findFirst({
                    where: { id: unitId, property: { companyId } },
                });
                if (!unit) {
                    throw new appError_js_1.AppError('Unit not found.', 404, 'NOT_FOUND');
                }
            }
            const tenant = await database_js_1.default.tenant.create({
                data: {
                    firstName,
                    lastName,
                    email,
                    phone,
                    unitId,
                    status: status || 'Pending',
                    imageUrl,
                    companyId,
                    dob: dob || null,
                    nationality: nationality || null,
                    idType: idType || null,
                    idNumber: idNumber || null,
                    emergencyName: emergencyName || null,
                    emergencyRelationship: emergencyRelationship || null,
                    emergencyPhone: emergencyPhone || null,
                    employer: employer || null,
                    position: position || null,
                    monthlyIncome: monthlyIncome ? Number(monthlyIncome) : null,
                    employmentStatus: employmentStatus || null,
                    currentAddress: currentAddress || null,
                    preferredName: preferredName || null,
                    altPhone: altPhone || null,
                    moveInDate: moveInDate || null,
                    invoiceStartDate: invoiceStartDate || null,
                    gender: gender || null,
                    previousBalance: previousBalance !== undefined && previousBalance !== '' ? Number(previousBalance) : 0,
                    openingBalance: openingBalance !== undefined && openingBalance !== '' ? Number(openingBalance) : (previousBalance !== undefined && previousBalance !== '' ? Number(previousBalance) : 0),
                },
            });
            if (password) {
                const role = await (0, roleHelper_js_1.ensureRole)('Tenant');
                const passwordHash = await bcrypt_1.default.hash(password, 12);
                await database_js_1.default.user.create({
                    data: {
                        email,
                        passwordHash,
                        firstName: firstName || 'Tenant',
                        lastName: lastName || 'User',
                        phone: phone || null,
                        roleId: role.id,
                        companyId,
                    },
                });
            }
            const smsOptInFlag = req.body?.smsOptIn === true ||
                req.body?.smsOptIn === 'true' ||
                req.body?.smsOptIn === 1 ||
                req.body?.smsOptIn === '1';
            if (companyId && tenant?.id) {
                await (0, smsConsentHelper_1.recordSmsConsent)({
                    tenantId: tenant.id,
                    companyId,
                    phoneNumber: tenant.phone || phone || null,
                    optedIn: smsOptInFlag,
                    consentSource: req.body?.consentSource || 'manager_add_tenant',
                }).catch((err) => {
                    console.error('[Tenant SMS Consent Record] Error:', err);
                });
            }
            if (companyId && email) {
                email_service_1.emailService.sendTenantWelcomeEmail(companyId, tenant, password).catch((err) => {
                    console.error('[Tenant Registration Email Trigger] Error:', err);
                });
            }
            if (companyId && tenant?.phone && smsOptInFlag) {
                sms_service_1.smsService.sendTenantWelcomeSms(companyId, tenant, password).catch((err) => {
                    console.error('[Tenant Registration SMS Trigger] Error:', err);
                });
            }
            return (0, apiResponse_js_1.sendSuccess)({ res, statusCode: 201, data: tenant });
        }
        catch (error) {
            if (error?.code === 'P2002' || error?.message?.includes('Unique constraint')) {
                return next(new appError_js_1.AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL'));
            }
            next(error);
        }
    }
    async getById(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const tenant = await database_js_1.default.tenant.findFirst({
                where: companyId ? { id: req.params.id, companyId } : { id: req.params.id },
                include: {
                    unit: {
                        include: {
                            property: true,
                        },
                    },
                    leases: true,
                    invoices: true,
                },
            });
            if (!tenant)
                throw new appError_js_1.AppError('Tenant not found.', 404, 'NOT_FOUND');
            const softDeleted = await (0, restoreBinFilter_js_1.getSoftDeletedSets)(companyId);
            const isUnitDeleted = Boolean((tenant.unitId && softDeleted.units.has(tenant.unitId)) ||
                (tenant.unit?.propertyId && (softDeleted.properties.has(tenant.unit.propertyId) || softDeleted.inactiveProperties.has(tenant.unit.propertyId))));
            const filteredInvoices = (tenant.invoices || []).filter((inv) => {
                if (softDeleted.invoices.has(inv.id))
                    return false;
                if (inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId)))
                    return false;
                if ((0, restoreBinFilter_js_1.isDeletedUnitRecord)(softDeleted, inv.propertyId, inv.unitNumber))
                    return false;
                return true;
            });
            const filteredLeases = (tenant.leases || []).filter((l) => !(l.unitId && softDeleted.units.has(l.unitId)) &&
                !(l.propertyId && (softDeleted.properties.has(l.propertyId) || softDeleted.inactiveProperties.has(l.propertyId))));
            const balanceDue = Number(filteredInvoices
                .reduce((sum, inv) => {
                const st = String(inv?.status || '').toLowerCase().trim();
                if (['paid', 'fully paid', 'fullypaid', 'cancelled', 'void', 'draft'].includes(st)) {
                    return sum;
                }
                const bal = inv.balance !== null && inv.balance !== undefined
                    ? Number(inv.balance)
                    : Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
                return sum + Math.max(0, bal);
            }, 0)
                .toFixed(2));
            return (0, apiResponse_js_1.sendSuccess)({
                res,
                data: {
                    ...tenant,
                    unitId: isUnitDeleted ? null : tenant.unitId,
                    unit: isUnitDeleted ? null : tenant.unit,
                    invoices: filteredInvoices,
                    leases: filteredLeases,
                    balanceDue,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async update(req, res, next) {
        try {
            const { firstName, lastName, email, phone, unitId, status, password, dob, nationality, idType, idNumber, emergencyName, emergencyRelationship, emergencyPhone, employer, position, monthlyIncome, employmentStatus, currentAddress, preferredName, altPhone, moveInDate, invoiceStartDate, gender, previousBalance, openingBalance, } = req.body;
            const companyId = req.user?.companyId;
            const id = req.params.id;
            const file = req.file;
            const oldTenant = await database_js_1.default.tenant.findFirst({
                where: companyId ? { id, companyId } : { id },
            });
            if (!oldTenant)
                throw new appError_js_1.AppError('Tenant not found.', 404, 'NOT_FOUND');
            if (unitId && companyId) {
                const unit = await database_js_1.default.unit.findFirst({
                    where: { id: unitId, property: { companyId } },
                });
                if (!unit) {
                    throw new appError_js_1.AppError('Unit not found.', 404, 'NOT_FOUND');
                }
            }
            let imageUrl = oldTenant.imageUrl;
            if (file) {
                try {
                    imageUrl = await new Promise((resolve, reject) => {
                        const uploadStream = cloudinary_js_1.default.uploader.upload_stream({ folder: 'talent' }, (error, result) => {
                            if (error)
                                return reject(error);
                            resolve(result?.secure_url || '');
                        });
                        uploadStream.end(file.buffer);
                    });
                }
                catch (err) {
                    console.error('Cloudinary tenant photo upload failed:', err);
                }
            }
            const tenant = await database_js_1.default.tenant.update({
                where: { id },
                data: {
                    firstName,
                    lastName,
                    email,
                    phone,
                    unitId,
                    status,
                    imageUrl,
                    dob: dob !== undefined ? dob : undefined,
                    nationality: nationality !== undefined ? nationality : undefined,
                    idType: idType !== undefined ? idType : undefined,
                    idNumber: idNumber !== undefined ? idNumber : undefined,
                    emergencyName: emergencyName !== undefined ? emergencyName : undefined,
                    emergencyRelationship: emergencyRelationship !== undefined ? emergencyRelationship : undefined,
                    emergencyPhone: emergencyPhone !== undefined ? emergencyPhone : undefined,
                    employer: employer !== undefined ? employer : undefined,
                    position: position !== undefined ? position : undefined,
                    monthlyIncome: monthlyIncome !== undefined ? (monthlyIncome ? Number(monthlyIncome) : null) : undefined,
                    employmentStatus: employmentStatus !== undefined ? employmentStatus : undefined,
                    currentAddress: currentAddress !== undefined ? currentAddress : undefined,
                    preferredName: preferredName !== undefined ? preferredName : undefined,
                    altPhone: altPhone !== undefined ? altPhone : undefined,
                    moveInDate: moveInDate !== undefined ? moveInDate : undefined,
                    invoiceStartDate: invoiceStartDate !== undefined ? invoiceStartDate : undefined,
                    gender: gender !== undefined ? gender : undefined,
                    previousBalance: previousBalance !== undefined && previousBalance !== '' ? Number(previousBalance) : undefined,
                    openingBalance: openingBalance !== undefined && openingBalance !== '' ? Number(openingBalance) : undefined,
                },
            });
            if (password) {
                const passwordHash = await bcrypt_1.default.hash(password, 12);
                const existingUser = await database_js_1.default.user.findFirst({
                    where: { email: oldTenant.email },
                });
                if (existingUser) {
                    await database_js_1.default.user.update({
                        where: { id: existingUser.id },
                        data: {
                            email,
                            passwordHash,
                            firstName: firstName || undefined,
                            lastName: lastName || undefined,
                            phone,
                        },
                    });
                }
                else {
                    const role = await (0, roleHelper_js_1.ensureRole)('Tenant');
                    await database_js_1.default.user.create({
                        data: {
                            email,
                            passwordHash,
                            firstName: firstName || 'Tenant',
                            lastName: lastName || 'User',
                            phone: phone || null,
                            roleId: role.id,
                            companyId,
                        },
                    });
                }
            }
            return (0, apiResponse_js_1.sendSuccess)({ res, data: tenant });
        }
        catch (error) {
            if (error?.code === 'P2002' || error?.message?.includes('Unique constraint')) {
                return next(new appError_js_1.AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL'));
            }
            next(error);
        }
    }
    async delete(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const id = req.params.id;
            const tenant = await database_js_1.default.tenant.findUnique({
                where: { id },
            });
            if (!tenant)
                throw new appError_js_1.AppError('Tenant not found.', 404, 'NOT_FOUND');
            if (companyId && tenant.companyId !== companyId) {
                throw new appError_js_1.AppError('Tenant not found.', 404, 'NOT_FOUND');
            }
            await database_js_1.default.$transaction(async (tx) => {
                await (0, permanentDeleteHelper_js_1.purgeTenantPermanently)(tx, id, tenant);
            });
            return (0, apiResponse_js_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.TenantController = TenantController;
exports.tenantController = new TenantController();
