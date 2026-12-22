"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ownerController = exports.OwnerController = void 0;
const database_js_1 = __importDefault(require("../config/database.js"));
const apiResponse_js_1 = require("../utils/apiResponse.js");
const bcrypt_1 = __importDefault(require("bcrypt"));
const companyHelper_js_1 = require("../utils/companyHelper.js");
const appError_js_1 = require("../utils/appError.js");
const roleHelper_js_1 = require("../utils/roleHelper.js");
const restoreBinFilter_js_1 = require("../utils/restoreBinFilter.js");
const permanentDeleteHelper_js_1 = require("../utils/permanentDeleteHelper.js");
class OwnerController {
    async getAll(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            if (!companyId && req.user?.roleName !== 'SuperAdmin' && req.user?.role !== 'SuperAdmin') {
                return (0, apiResponse_js_1.sendSuccess)({ res, data: [] });
            }
            const softDeleted = await (0, restoreBinFilter_js_1.getSoftDeletedSets)(companyId);
            const rawOwners = await database_js_1.default.owner.findMany({
                where: companyId ? { companyId } : {},
                include: {
                    properties: true,
                },
            });
            const owners = rawOwners.filter((o) => !softDeleted.owners.has(o.id));
            return (0, apiResponse_js_1.sendSuccess)({ res, data: owners });
        }
        catch (error) {
            next(error);
        }
    }
    async create(req, res, next) {
        try {
            const { name, firstName, lastName, email, phone, payoutMethod, password, propertiesOwned } = req.body;
            const resolvedName = name || `${firstName || ''} ${lastName || ''}`.trim() || 'Unknown';
            const companyId = await (0, companyHelper_js_1.getManagerCompanyId)(req, req.body.companyId || req.user?.companyId);
            if (email) {
                const normEmail = email.trim().toLowerCase();
                const existingOwner = await database_js_1.default.owner.findFirst({ where: { email: normEmail } });
                if (existingOwner) {
                    throw new appError_js_1.AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL');
                }
                const existingUser = await database_js_1.default.user.findFirst({ where: { email: normEmail } });
                if (existingUser) {
                    const activeCompany = await database_js_1.default.company.findFirst({ where: { email: normEmail } });
                    const activeTenant = await database_js_1.default.tenant.findFirst({ where: { email: normEmail } });
                    if (activeCompany || activeTenant) {
                        throw new appError_js_1.AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL');
                    }
                    else {
                        // Remove orphaned user record to allow fresh owner creation
                        await database_js_1.default.user.deleteMany({ where: { email: normEmail } });
                    }
                }
            }
            const owner = await database_js_1.default.owner.create({
                data: {
                    name: resolvedName,
                    email,
                    phone,
                    payoutMethod: payoutMethod || 'ACH/Direct Deposit',
                    companyId,
                },
            });
            if (Array.isArray(propertiesOwned) && propertiesOwned.length > 0) {
                await database_js_1.default.property.updateMany({
                    where: { id: { in: propertiesOwned } },
                    data: { ownerId: owner.id },
                });
            }
            if (password) {
                const role = await (0, roleHelper_js_1.ensureRole)('Owner');
                const passwordHash = await bcrypt_1.default.hash(password, 12);
                const [first = '', ...lastParts] = resolvedName.split(' ');
                const last = lastParts.join(' ') || 'Owner';
                await database_js_1.default.user.create({
                    data: {
                        email,
                        passwordHash,
                        firstName: first || 'Owner',
                        lastName: last,
                        phone: phone || null,
                        roleId: role.id,
                        companyId,
                    },
                });
            }
            return (0, apiResponse_js_1.sendSuccess)({ res, statusCode: 201, data: owner });
        }
        catch (error) {
            if (error?.code === 'P2002' || error?.message?.includes('Unique constraint')) {
                return next(new appError_js_1.AppError('Email address is already registered.', 400, 'DUPLICATE_EMAIL'));
            }
            next(error);
        }
    }
    async update(req, res, next) {
        try {
            const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const { name, firstName, lastName, email, phone, payoutMethod, password, propertiesOwned } = req.body;
            const resolvedName = name || `${firstName || ''} ${lastName || ''}`.trim() || 'Unknown';
            const companyId = req.user?.companyId;
            const oldOwner = await database_js_1.default.owner.findUnique({
                where: { id },
            });
            const owner = await database_js_1.default.owner.update({
                where: companyId ? { id, companyId } : { id },
                data: {
                    name: resolvedName,
                    email,
                    phone,
                    payoutMethod,
                },
            });
            if (Array.isArray(propertiesOwned)) {
                if (propertiesOwned.length > 0) {
                    await database_js_1.default.property.updateMany({
                        where: { id: { in: propertiesOwned } },
                        data: { ownerId: owner.id },
                    });
                }
            }
            if (password && oldOwner) {
                const passwordHash = await bcrypt_1.default.hash(password, 12);
                const [first = '', ...lastParts] = resolvedName.split(' ');
                const last = lastParts.join(' ') || 'Owner';
                const existingUser = await database_js_1.default.user.findFirst({
                    where: { email: oldOwner.email },
                });
                if (existingUser) {
                    await database_js_1.default.user.update({
                        where: { id: existingUser.id },
                        data: {
                            email,
                            passwordHash,
                            firstName: first || 'Owner',
                            lastName: last,
                            phone,
                        },
                    });
                }
                else {
                    const role = await (0, roleHelper_js_1.ensureRole)('Owner');
                    await database_js_1.default.user.create({
                        data: {
                            email,
                            passwordHash,
                            firstName: first || 'Owner',
                            lastName: last,
                            phone: phone || null,
                            roleId: role.id,
                            companyId,
                        },
                    });
                }
            }
            return (0, apiResponse_js_1.sendSuccess)({ res, data: owner });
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
            const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const companyId = req.user?.companyId;
            const permanent = req.query.permanent === 'true' || req.body?.permanent === true;
            const ownerExists = await database_js_1.default.owner.findFirst({
                where: companyId ? { id, companyId } : { id },
            });
            if (!ownerExists) {
                return res.status(404).json({ success: false, error: 'Owner not found' });
            }
            if (!permanent) {
                // Pure Soft-Delete: Keep DB records intact, mark owned properties Deleted and free assigned tenants
                await database_js_1.default.$transaction(async (tx) => {
                    const ownedProps = await tx.property.findMany({
                        where: { ownerId: id },
                        include: {
                            units: {
                                include: {
                                    tenants: { select: { id: true, status: true } },
                                },
                            },
                        },
                    });
                    const propIds = ownedProps.map((p) => p.id);
                    const unitTenantMap = [];
                    const unitIds = [];
                    for (const p of ownedProps) {
                        for (const u of p.units || []) {
                            unitIds.push(u.id);
                            const activeT = (u.tenants || []).find((t) => t.status !== 'Inactive') || u.tenants?.[0] || null;
                            unitTenantMap.push({
                                unitId: u.id,
                                propertyId: p.id,
                                unitNumber: u.unitNumber,
                                tenantId: activeT?.id || null,
                            });
                        }
                    }
                    if (propIds.length > 0) {
                        await tx.property.updateMany({
                            where: { id: { in: propIds } },
                            data: { status: 'Deleted' },
                        });
                    }
                    if (unitIds.length > 0) {
                        await tx.tenant.updateMany({
                            where: { unitId: { in: unitIds } },
                            data: { unitId: null },
                        });
                    }
                    // Enrich restore_bin snapshot with unit-tenant map so restore/conflict check has exact history
                    const binRows = (await tx.$queryRawUnsafe(`SELECT id, data FROM restore_bin WHERE entityType = 'Owner' AND entityId = ? ORDER BY deletedAt DESC LIMIT 1`, id).catch(() => []));
                    if (Array.isArray(binRows) && binRows[0]?.id) {
                        let parsedData = {};
                        try {
                            parsedData = JSON.parse(binRows[0].data || '{}');
                        }
                        catch { }
                        parsedData.properties = propIds;
                        parsedData.ownerUnitTenants = unitTenantMap;
                        await tx.$executeRawUnsafe(`UPDATE restore_bin SET data = ? WHERE id = ?`, JSON.stringify(parsedData), binRows[0].id).catch(() => { });
                    }
                }, { maxWait: 10000, timeout: 30000 });
                return (0, apiResponse_js_1.sendSuccess)({ res, message: 'Owner soft-deleted successfully' });
            }
            await database_js_1.default.$transaction(async (tx) => {
                await (0, permanentDeleteHelper_js_1.purgeOwnerPermanently)(tx, id, ownerExists);
            }, { maxWait: 10000, timeout: 30000 });
            return (0, apiResponse_js_1.sendSuccess)({ res, message: 'Owner deleted successfully' });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.OwnerController = OwnerController;
exports.ownerController = new OwnerController();
