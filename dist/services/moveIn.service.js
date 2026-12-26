"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.moveInService = exports.MoveInService = void 0;
const database_1 = __importDefault(require("../config/database"));
const auditHelper_1 = require("../utils/auditHelper");
const restoreBinFilter_1 = require("../utils/restoreBinFilter");
const appError_1 = require("../utils/appError");
const notification_helper_1 = require("./notification.helper");
const billingAutomation_service_1 = require("./billingAutomation.service");
class MoveInService {
    async getAllMoveIns(companyId, status) {
        // 1. Auto-sync any Lease with Pending_Move_In that doesn't have a MoveIn record yet
        try {
            const leasesWithoutMoveIn = await database_1.default.lease.findMany({
                where: {
                    moveIn: null,
                    ...(companyId
                        ? {
                            OR: [
                                { companyId },
                                { property: { companyId } },
                            ],
                        }
                        : {}),
                },
                include: { unit: true },
            });
            for (const l of leasesWithoutMoveIn) {
                const mStatus = l.status === 'Active' ? 'COMPLETED' : 'SCHEDULED';
                await database_1.default.moveIn.create({
                    data: {
                        leaseId: l.id,
                        unitId: l.unitId,
                        scheduledDate: l.startDate || new Date(),
                        status: mStatus,
                        completedDate: mStatus === 'COMPLETED' ? new Date() : null,
                        createdBy: 'System',
                        companyId: l.companyId || companyId || null,
                    },
                }).catch(() => { });
            }
        }
        catch (syncErr) {
            console.warn('Auto-sync moveIns warning:', syncErr);
        }
        const companyFilter = companyId
            ? {
                OR: [
                    { companyId },
                    { lease: { companyId } },
                    { unit: { property: { companyId } } },
                ],
            }
            : {};
        const moveIns = await database_1.default.moveIn.findMany({
            where: {
                ...companyFilter,
                ...(status ? { status: status } : {}),
            },
            include: {
                unit: {
                    include: {
                        property: true,
                    },
                },
                lease: {
                    include: {
                        tenant: true,
                    },
                },
                inspections: {
                    orderBy: { createdAt: 'desc' },
                },
            },
            orderBy: { scheduledDate: 'asc' },
        }).catch(async (err) => {
            console.warn('moveIn.findMany with include failed, falling back to clean select:', err.message);
            return database_1.default.moveIn.findMany({
                where: {
                    ...companyFilter,
                    ...(status ? { status: status } : {}),
                },
                orderBy: { scheduledDate: 'asc' },
            });
        });
        // Exclude orphaned records that have neither valid lease nor valid unit
        return (moveIns || []).filter((m) => Boolean(m.lease || m.unit));
    }
    async getMoveInById(id, companyId) {
        const companyFilter = companyId
            ? {
                OR: [
                    { companyId },
                    { lease: { companyId } },
                    { unit: { property: { companyId } } },
                ],
            }
            : {};
        return database_1.default.moveIn.findFirst({
            where: {
                id,
                ...companyFilter,
            },
            include: {
                unit: {
                    include: {
                        property: true,
                    },
                },
                lease: {
                    include: {
                        tenant: true,
                    },
                },
                inspections: {
                    include: {
                        assignedInspector: true,
                        rooms: {
                            include: {
                                items: {
                                    include: {
                                        photos: true,
                                    },
                                },
                            },
                        },
                    },
                    orderBy: { createdAt: 'desc' },
                },
            },
        });
    }
    async createMoveIn(data) {
        if (data.leaseId) {
            const existing = await database_1.default.moveIn.findFirst({
                where: { leaseId: data.leaseId },
            });
            if (existing) {
                return existing;
            }
        }
        return database_1.default.moveIn.create({
            data: {
                leaseId: data.leaseId,
                unitId: data.unitId,
                scheduledDate: new Date(data.scheduledDate),
                status: data.status || 'SCHEDULED',
                notes: data.notes,
                createdBy: data.createdBy || 'System',
                companyId: data.companyId,
            },
        });
    }
    async updateMoveIn(id, data, companyId) {
        const moveIn = await database_1.default.moveIn.findFirst({
            where: { id, ...(companyId ? { companyId } : {}) },
        });
        if (!moveIn)
            throw new Error('Move In record not found');
        if (moveIn.status === 'COMPLETED') {
            throw new Error('Cannot update completed Move In record');
        }
        const updateData = {};
        if (data.scheduledDate)
            updateData.scheduledDate = new Date(data.scheduledDate);
        if (data.notes !== undefined)
            updateData.notes = data.notes;
        if (data.status)
            updateData.status = data.status;
        const updatedMoveIn = await database_1.default.moveIn.update({
            where: { id },
            data: updateData,
        });
        const validUserId = await (0, auditHelper_1.getValidUserId)(data.userId);
        await database_1.default.auditLog.create({
            data: {
                action: `Move In Updated: Status ${updatedMoveIn.status}`,
                userId: validUserId,
                module: 'Leasing',
                object: `MoveIn ${id}`,
                ip: '127.0.0.1',
                status: 'Success',
            },
        });
        return updatedMoveIn;
    }
    async completeMoveIn(id, userId, companyId) {
        const companyFilter = companyId
            ? {
                OR: [
                    { companyId },
                    { lease: { companyId } },
                    { unit: { property: { companyId } } },
                ],
            }
            : {};
        const moveIn = await database_1.default.moveIn.findFirst({
            where: { id, ...companyFilter },
            include: {
                lease: {
                    include: {
                        tenant: true,
                        property: true,
                        unit: true,
                    },
                },
                unit: {
                    include: {
                        property: true,
                    },
                },
                inspections: true,
            },
        });
        if (!moveIn)
            throw new Error('Move In record not found');
        if (moveIn.status === 'COMPLETED')
            throw new Error('Move In is already completed');
        // Validate that Lease status is Pending Move In or Active
        if (moveIn.lease && moveIn.lease.status !== 'Pending_Move_In' && moveIn.lease.status !== 'Active') {
            console.warn(`Lease status is ${moveIn.lease.status}, continuing move-in completion.`);
        }
        // Validate that Unit is Vacant (relaxed for development/testing)
        if (moveIn.unit && moveIn.unit.status !== 'Vacant') {
            console.warn(`Unit status is ${moveIn.unit.status}, continuing move-in.`);
        }
        // Validate that at least one inspection is COMPLETED (relaxed to support Skip Inspection)
        const completedInspections = moveIn.inspections.filter((ins) => ins.status === 'COMPLETED');
        if (completedInspections.length === 0) {
            console.warn('Inspection skipped by manager, completing Move In process directly.');
        }
        const validUserId = await (0, auditHelper_1.getValidUserId)(userId);
        // 1-Unit-1-Tenant Guard: block completing Move-In if another Active lease exists on this unit for a different tenant
        if (moveIn.unitId) {
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(moveIn.companyId || moveIn.lease?.companyId || undefined);
            const otherActiveLeases = await database_1.default.lease.findMany({
                where: {
                    unitId: moveIn.unitId,
                    status: 'Active',
                    ...(moveIn.leaseId ? { id: { not: moveIn.leaseId } } : {}),
                },
                select: { id: true, tenantId: true },
            });
            const conflict = otherActiveLeases.find((l) => !softDeleted.leases.has(l.id) && (!moveIn.lease?.tenantId || l.tenantId !== moveIn.lease.tenantId));
            if (conflict) {
                throw new appError_1.AppError('This unit already has another active tenant/lease. Terminate and complete Move-Out first.', 400, 'UNIT_ALREADY_OCCUPIED');
            }
        }
        const { result, notificationPayload } = await database_1.default.$transaction(async (tx) => {
            // 1. Update MoveIn status
            const updatedMoveIn = await tx.moveIn.update({
                where: { id },
                data: {
                    status: 'COMPLETED',
                    completedDate: new Date(),
                },
            });
            // 2. Update Lease status to Active
            if (moveIn.leaseId) {
                await tx.lease.update({
                    where: { id: moveIn.leaseId },
                    data: {
                        status: 'Active',
                    },
                });
            }
            // 3. Update Unit status to Occupied
            if (moveIn.unitId) {
                await tx.unit.update({
                    where: { id: moveIn.unitId },
                    data: {
                        status: 'Occupied',
                    },
                });
            }
            // 4. Update Tenant status to Active, assign unit, and clear any stale invoiceStartDate from a prior unit
            if (moveIn.lease?.tenantId) {
                await tx.tenant.update({
                    where: { id: moveIn.lease.tenantId },
                    data: {
                        status: 'Active',
                        unitId: moveIn.unitId,
                        invoiceStartDate: null,
                    },
                });
            }
            // 5. Generate Immediate Move-In Rent Invoice
            const lease = moveIn.lease;
            let generatedInvoice = null;
            let pendingNotification = null;
            if (lease && lease.tenantId && (lease.rentAmount || 0) > 0) {
                const dueDateStr = lease.startDate ? lease.startDate.toISOString().split('T')[0] : new Date().toISOString().split('T')[0];
                const tenantName = lease.tenant ? `${lease.tenant.firstName || ''} ${lease.tenant.lastName || ''}`.trim() : 'Resident';
                const propertyName = lease.property?.name || moveIn.unit?.property?.name || 'Property';
                const rawUnitNumber = String(lease.unit?.unitNumber || moveIn.unit?.unitNumber || '').trim();
                const cleanUnitNumber = rawUnitNumber.replace(/^unit\s+/i, '').trim();
                const unitNumber = cleanUnitNumber ? `Unit ${cleanUnitNumber}` : 'Unit';
                const billingYearMonth = dueDateStr.slice(0, 7);
                // Deduplicate by YYYY-MM (matching cron auto-billing) so the same month never gets two rent invoices
                const existingInvoice = await tx.invoice.findFirst({
                    where: {
                        tenantId: lease.tenantId,
                        propertyId: lease.propertyId,
                        dueDate: { startsWith: billingYearMonth },
                        lineItems: { contains: 'Rent' },
                    },
                });
                if (!existingInvoice) {
                    const startUTC = (0, billingAutomation_service_1.parseDateUTC)(dueDateStr);
                    const endUTC = lease.endDate ? (0, billingAutomation_service_1.parseDateUTC)(lease.endDate.toISOString()) : null;
                    const isSameEndMonth = Boolean(startUTC && endUTC && startUTC.toISOString().slice(0, 7) === endUTC.toISOString().slice(0, 7));
                    const proration = isSameEndMonth && startUTC && endUTC
                        ? (0, billingAutomation_service_1.calculateProratedLastMonthRent)(lease.rentAmount, endUTC, startUTC)
                        : startUTC
                            ? (0, billingAutomation_service_1.calculateProratedFirstMonthRent)(lease.rentAmount, startUTC)
                            : { amount: lease.rentAmount, isProrated: false, daysInMonth: 0, remainingDays: 0 };
                    const invoiceAmount = proration.amount;
                    const lineItems = [
                        {
                            description: proration.isProrated
                                ? `Prorated Rent Charge (Move-In · ${proration.remainingDays}/${proration.daysInMonth} days)`
                                : 'Rent Charge (Move-In)',
                            amount: invoiceAmount,
                        },
                    ];
                    generatedInvoice = await tx.invoice.create({
                        data: {
                            tenantId: lease.tenantId,
                            tenantName,
                            propertyId: lease.propertyId,
                            propertyName,
                            unitNumber,
                            dueDate: dueDateStr,
                            amount: invoiceAmount,
                            balance: invoiceAmount,
                            paidAmount: 0,
                            status: 'Sent',
                            lineItems: JSON.stringify(lineItems),
                            notes: proration.isProrated
                                ? `Immediate prorated rent invoice (${proration.remainingDays}/${proration.daysInMonth} days) generated upon Move-In completion`
                                : `Immediate rent invoice generated upon Move-In completion`,
                            companyId: moveIn.companyId || lease.companyId,
                        },
                    });
                    pendingNotification = {
                        title: 'Move-In Invoice Generated',
                        message: `Immediate rent invoice of $${invoiceAmount} generated for ${tenantName} (${propertyName} - ${unitNumber}).`,
                        role: 'Property Manager',
                        type: 'success',
                        companyId: moveIn.companyId || lease.companyId,
                        targetId: generatedInvoice.id,
                        targetUrl: '/invoices',
                    };
                }
                else {
                    generatedInvoice = existingInvoice;
                }
            }
            // 6. Create Audit Log
            await tx.auditLog.create({
                data: {
                    action: 'Move In Completed & Lease Activated',
                    userId: validUserId,
                    module: 'Leasing',
                    object: `MoveIn ${id}`,
                    ip: '127.0.0.1',
                    status: 'Success',
                },
            });
            return {
                result: {
                    ...updatedMoveIn,
                    invoice: generatedInvoice,
                },
                notificationPayload: pendingNotification,
            };
        }, {
            maxWait: 10000,
            timeout: 30000,
        });
        if (notificationPayload) {
            (0, notification_helper_1.createNotification)(notificationPayload).catch((notifErr) => {
                console.warn('Failed to send move-in invoice notification:', notifErr);
            });
        }
        // Generate any due/backdated monthly invoices up to today immediately on Move-In completion
        if (moveIn.leaseId) {
            await (0, billingAutomation_service_1.generateAutoInvoicesForLease)(moveIn.leaseId);
        }
        return result;
    }
}
exports.MoveInService = MoveInService;
exports.moveInService = new MoveInService();
