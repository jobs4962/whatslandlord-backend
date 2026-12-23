"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReportRepository = void 0;
const database_1 = __importDefault(require("../../config/database"));
const restoreBinFilter_1 = require("../../utils/restoreBinFilter");
class ReportRepository {
    // Helper: Fetch soft-deleted entity IDs from restore_bin so soft-deleted records are never counted
    async getSoftDeletedIds(companyId) {
        const result = {
            properties: [],
            units: [],
            leases: [],
            tenants: [],
            invoices: [],
            payments: [],
            workOrders: [],
            serviceRequests: [],
        };
        try {
            const rows = await database_1.default.$queryRawUnsafe(`SELECT entityType, entityId FROM restore_bin ${companyId ? 'WHERE companyId = ? OR companyId IS NULL' : ''}`, ...(companyId ? [companyId] : []));
            for (const r of rows || []) {
                const type = String(r.entityType || '').toLowerCase().replace(/[\s_-]/g, '');
                const id = String(r.entityId || '');
                if (!id)
                    continue;
                if (type === 'property')
                    result.properties.push(id);
                else if (type === 'unit')
                    result.units.push(id);
                else if (type === 'lease')
                    result.leases.push(id);
                else if (type === 'tenant')
                    result.tenants.push(id);
                else if (type === 'invoice')
                    result.invoices.push(id);
                else if (type === 'payment' || type === 'rentpayment')
                    result.payments.push(id);
                else if (type === 'workorder')
                    result.workOrders.push(id);
                else if (type === 'servicerequest')
                    result.serviceRequests.push(id);
            }
        }
        catch {
            // restore_bin table may not exist yet; ignore safely
        }
        return result;
    }
    // 1. Rent Roll Report Data
    async getRentRollData(params) {
        const { propertyIds, propertyId, unitId, tenantId, leaseStatus, startDate, endDate, search, page, limit, sortBy, sortOrder = 'asc' } = params;
        const softDeleted = await this.getSoftDeletedIds(params.companyId);
        const activePropertyIds = (propertyId ? propertyIds.filter((id) => id === propertyId) : propertyIds).filter((id) => !softDeleted.properties.includes(id));
        if (activePropertyIds.length === 0) {
            return {
                units: [],
                totalRecords: 0,
                summary: {
                    totalMonthlyRent: 0,
                    totalPotentialRent: 0,
                    totalVacancyLoss: 0,
                    totalSecurityDeposits: 0,
                    occupiedCount: 0,
                    vacantCount: 0,
                    totalUnits: 0,
                },
            };
        }
        // 1. Build whereClause for filtered list of active, non-deleted units
        const whereClause = {
            propertyId: { in: activePropertyIds },
            ...(softDeleted.units.length > 0 ? { id: { notIn: softDeleted.units } } : {}),
            property: {
                status: { notIn: ['Inactive', 'Deleted', 'Draft'] },
                ...(params.companyId ? { companyId: params.companyId } : {}),
            },
        };
        if (unitId) {
            if (softDeleted.units.includes(unitId)) {
                return {
                    units: [],
                    totalRecords: 0,
                    summary: {
                        totalMonthlyRent: 0,
                        totalPotentialRent: 0,
                        totalVacancyLoss: 0,
                        totalSecurityDeposits: 0,
                        occupiedCount: 0,
                        vacantCount: 0,
                        totalUnits: 0,
                    },
                };
            }
            whereClause.id = unitId;
        }
        if (tenantId) {
            whereClause.OR = [
                { tenants: { some: { id: tenantId, status: { not: 'Inactive' } } } },
                { leases: { some: { tenantId, status: { notIn: ['Terminated', 'Cancelled'] } } } },
            ];
        }
        if (leaseStatus) {
            const ls = leaseStatus.toLowerCase().trim();
            if (ls === 'active' || ls === 'occupied') {
                whereClause.OR = [
                    {
                        leases: {
                            some: {
                                status: 'Active',
                                ...(softDeleted.leases.length > 0 ? { id: { notIn: softDeleted.leases } } : {}),
                            },
                        },
                    },
                    {
                        status: 'Occupied',
                        tenants: {
                            some: {
                                status: 'Active',
                                ...(softDeleted.tenants.length > 0 ? { id: { notIn: softDeleted.tenants } } : {}),
                            },
                        },
                    },
                ];
            }
            else if (ls === 'vacant') {
                whereClause.AND = [
                    {
                        leases: {
                            none: {
                                status: 'Active',
                                ...(softDeleted.leases.length > 0 ? { id: { notIn: softDeleted.leases } } : {}),
                            },
                        },
                    },
                    {
                        OR: [
                            { status: { not: 'Occupied' } },
                            { tenants: { none: { status: 'Active' } } },
                        ],
                    },
                ];
            }
            else if (ls === 'pending' || ls === 'pending_move_in' || ls === 'pending move in' || ls === 'reserved') {
                whereClause.OR = [
                    { leases: { some: { status: 'Pending_Move_In' } } },
                    { status: 'Reserved' },
                ];
            }
            else if (ls === 'ended' || ls === 'expired' || ls === 'terminated' || ls === 'draft') {
                const targetStatus = leaseStatus.charAt(0).toUpperCase() + leaseStatus.slice(1).toLowerCase();
                whereClause.leases = {
                    some: {
                        status: targetStatus,
                        ...(softDeleted.leases.length > 0 ? { id: { notIn: softDeleted.leases } } : {}),
                    },
                };
            }
            else if (ls !== 'all' && ls !== 'all statuses' && ls !== 'all_statuses') {
                whereClause.OR = [
                    { leases: { some: { status: leaseStatus } } },
                    { status: leaseStatus },
                ];
            }
        }
        if (startDate || endDate) {
            const leaseDateFilter = {};
            if (startDate)
                leaseDateFilter.gte = startDate;
            if (endDate)
                leaseDateFilter.lte = endDate;
            const dateConditions = [
                { leases: { some: { startDate: leaseDateFilter } } },
                { leases: { some: { endDate: leaseDateFilter } } },
            ];
            if (whereClause.AND) {
                whereClause.AND.push({ OR: dateConditions });
            }
            else {
                whereClause.AND = [{ OR: dateConditions }];
            }
        }
        if (search) {
            const searchConditions = [
                { unitNumber: { contains: search } },
                { property: { name: { contains: search } } },
                { tenants: { some: { status: { not: 'Inactive' }, OR: [{ firstName: { contains: search } }, { lastName: { contains: search } }] } } },
                { leases: { some: { tenant: { status: { not: 'Inactive' }, OR: [{ firstName: { contains: search } }, { lastName: { contains: search } }] } } } },
            ];
            if (whereClause.AND) {
                whereClause.AND.push({ OR: searchConditions });
            }
            else {
                whereClause.AND = [{ OR: searchConditions }];
            }
        }
        const skip = (page - 1) * limit;
        let orderBy = [
            { property: { name: 'asc' } },
            { unitNumber: 'asc' },
        ];
        if (sortBy === 'rentAmount' || sortBy === 'monthlyRent' || sortBy === 'potentialRent')
            orderBy = { rentAmount: sortOrder };
        if (sortBy === 'securityDeposit')
            orderBy = { securityDeposit: sortOrder };
        if (sortBy === 'unitNumber')
            orderBy = { unitNumber: sortOrder };
        const leaseWhereFilter = {
            ...(params.companyId ? { companyId: params.companyId } : {}),
            ...(softDeleted.leases.length > 0 ? { id: { notIn: softDeleted.leases } } : {}),
        };
        const tenantCompanyFilter = {
            ...(params.companyId ? { companyId: params.companyId } : {}),
        };
        const [rawUnits, totalRecords, summaryUnits] = await Promise.all([
            database_1.default.unit.findMany({
                where: whereClause,
                include: {
                    property: true,
                    tenants: {
                        where: tenantCompanyFilter,
                    },
                    leases: {
                        where: leaseWhereFilter,
                        orderBy: { startDate: 'desc' },
                    },
                },
                orderBy,
                skip,
                take: limit,
            }).catch(async () => {
                const fallbackUnits = await database_1.default.unit.findMany({
                    where: whereClause,
                    include: {
                        tenants: {
                            where: tenantCompanyFilter,
                        },
                        leases: {
                            where: leaseWhereFilter,
                            orderBy: { startDate: 'desc' },
                        },
                    },
                    orderBy,
                    skip,
                    take: limit,
                });
                const propIds = Array.from(new Set(fallbackUnits.map((u) => u.propertyId).filter(Boolean)));
                const props = propIds.length ? await database_1.default.property.findMany({ where: { id: { in: propIds } } }) : [];
                const propMap = new Map(props.map((p) => [p.id, p]));
                return fallbackUnits.map((u) => ({
                    ...u,
                    property: propMap.get(u.propertyId) || null,
                }));
            }),
            database_1.default.unit.count({ where: whereClause }),
            database_1.default.unit.findMany({
                where: whereClause,
                include: {
                    tenants: {
                        where: tenantCompanyFilter,
                    },
                    leases: {
                        where: leaseWhereFilter,
                        orderBy: { startDate: 'desc' },
                    },
                },
            }),
        ]);
        const allLeaseTenantIds = Array.from(new Set([...rawUnits, ...summaryUnits]
            .flatMap((u) => u.leases || [])
            .map((l) => l.tenantId)
            .filter((id) => Boolean(id) && !softDeleted.tenants.includes(String(id)))));
        const leaseTenants = allLeaseTenantIds.length
            ? await database_1.default.tenant.findMany({
                where: {
                    id: { in: allLeaseTenantIds },
                    ...(params.companyId ? { companyId: params.companyId } : {}),
                    status: { notIn: ['Inactive'] },
                },
            })
            : [];
        const leaseTenantMap = new Map(leaseTenants.map((t) => [t.id, t]));
        // Auto-clean orphaned active leases whose tenant was deleted or soft-deleted
        const orphanedLeaseIds = [...rawUnits, ...summaryUnits]
            .flatMap((u) => u.leases || [])
            .filter((l) => l.status === 'Active' && (!l.tenantId || !leaseTenantMap.has(l.tenantId)))
            .map((l) => l.id);
        if (orphanedLeaseIds.length > 0) {
            await database_1.default.lease
                .updateMany({
                where: { id: { in: Array.from(new Set(orphanedLeaseIds)) } },
                data: { status: 'Ended' },
            })
                .catch(() => { });
        }
        const ghostOccupiedUnitIds = [];
        const units = rawUnits.map((u) => {
            const validTenants = (u.tenants || []).filter((t) => t && t.status === 'Active' && !softDeleted.tenants.includes(t.id));
            const validLeases = (u.leases || [])
                .filter((l) => l.tenantId && leaseTenantMap.has(l.tenantId) && !softDeleted.leases.includes(l.id))
                .map((l) => ({
                ...l,
                tenant: leaseTenantMap.get(l.tenantId) || null,
            }));
            const activeLease = validLeases.find((l) => l.status === 'Active') || null;
            const hasRealOccupant = Boolean(activeLease) || (u.status === 'Occupied' && validTenants.length > 0);
            if (u.status === 'Occupied' && !hasRealOccupant) {
                ghostOccupiedUnitIds.push(u.id);
            }
            return {
                ...u,
                status: hasRealOccupant ? 'Occupied' : (u.status === 'Occupied' ? 'Vacant' : u.status),
                tenants: validTenants,
                leases: validLeases,
            };
        });
        if (ghostOccupiedUnitIds.length > 0) {
            await database_1.default.unit
                .updateMany({
                where: { id: { in: Array.from(new Set(ghostOccupiedUnitIds)) } },
                data: { status: 'Vacant' },
            })
                .catch(() => { });
        }
        let totalMonthlyRent = 0;
        let totalPotentialRent = 0;
        let totalVacancyLoss = 0;
        let totalSecurityDeposits = 0;
        let occupiedCount = 0;
        let vacantCount = 0;
        summaryUnits.forEach((u) => {
            const validTenants = (u.tenants || []).filter((t) => t && t.status === 'Active' && !softDeleted.tenants.includes(t.id));
            const validLeases = (u.leases || []).filter((l) => l.tenantId && leaseTenantMap.has(l.tenantId) && !softDeleted.leases.includes(l.id));
            const activeLease = validLeases.find((l) => l.status === 'Active') || null;
            // Strict Occupancy Check: Unit is Occupied ONLY if it has a valid Active Lease OR (unit is Occupied AND has an Active non-deleted Tenant)
            const isOccupied = Boolean(activeLease) || (u.status === 'Occupied' && validTenants.length > 0);
            const unitMarketRent = Number(u.rentAmount || 0);
            const activeRent = activeLease ? Number(activeLease.rentAmount ?? unitMarketRent) : unitMarketRent;
            const actualMonthlyRent = isOccupied ? activeRent : 0;
            const potentialRent = isOccupied ? activeRent : unitMarketRent;
            const vacancyLoss = isOccupied ? 0 : unitMarketRent;
            const depositHeld = isOccupied
                ? Number(activeLease ? (activeLease.depositAmount ?? u.securityDeposit ?? 0) : (u.securityDeposit ?? 0))
                : 0;
            if (isOccupied) {
                occupiedCount++;
            }
            else {
                vacantCount++;
            }
            totalMonthlyRent += actualMonthlyRent;
            totalPotentialRent += potentialRent;
            totalVacancyLoss += vacancyLoss;
            totalSecurityDeposits += depositHeld;
        });
        return {
            units,
            totalRecords,
            summary: {
                totalMonthlyRent,
                totalPotentialRent,
                totalVacancyLoss,
                totalSecurityDeposits,
                occupiedCount,
                vacantCount,
                totalUnits: totalRecords,
            },
        };
    }
    // 2. Occupancy Report Data
    async getOccupancyData(params) {
        const { companyId, propertyIds, propertyId, search, page, limit } = params;
        const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
        const activePropertyIds = (propertyId ? [propertyId] : propertyIds).filter((id) => !softDeleted.properties.has(id) && !softDeleted.inactiveProperties.has(id));
        if (activePropertyIds.length === 0) {
            return { properties: [], totalRecords: 0, summary: { portfolioTotalUnits: 0, portfolioOccupiedUnits: 0, portfolioVacantUnits: 0, portfolioMaintenanceUnits: 0, overallOccupancyPercentage: 0, totalProperties: 0 } };
        }
        const whereClause = {
            id: { in: activePropertyIds },
            status: { notIn: ['Inactive', 'Deleted'] },
        };
        const skip = (page - 1) * limit;
        const allMatchedProperties = await database_1.default.property.findMany({
            where: whereClause,
            include: {
                units: {
                    select: {
                        id: true,
                        status: true,
                    },
                },
            },
            orderBy: [
                { units: { _count: 'desc' } },
                { name: 'asc' },
            ],
        });
        const searchLower = search ? String(search).trim().toLowerCase() : '';
        const searchedProperties = (searchLower
            ? allMatchedProperties.filter((p) => String(p.name || '').toLowerCase().includes(searchLower))
            : allMatchedProperties).map((p) => ({
            ...p,
            units: (p.units || []).filter((u) => !softDeleted.units.has(u.id) && String(u.status) !== 'Deleted'),
        }));
        const totalRecords = searchedProperties.length;
        const properties = searchedProperties.slice(skip, skip + limit);
        let portfolioTotalUnits = 0;
        let portfolioOccupiedUnits = 0;
        let portfolioMaintenanceUnits = 0;
        let portfolioVacantUnits = 0;
        searchedProperties.forEach((p) => {
            (p.units || []).forEach((u) => {
                portfolioTotalUnits += 1;
                if (u.status === 'Occupied') {
                    portfolioOccupiedUnits++;
                }
                else if (u.status === 'UnderMaintenance') {
                    portfolioMaintenanceUnits++;
                }
                else {
                    portfolioVacantUnits++;
                }
            });
        });
        const overallOccupancyPercentage = portfolioTotalUnits > 0
            ? parseFloat(((portfolioOccupiedUnits / portfolioTotalUnits) * 100).toFixed(1))
            : 0.0;
        return {
            properties,
            totalRecords,
            summary: {
                portfolioTotalUnits,
                portfolioOccupiedUnits,
                portfolioVacantUnits,
                portfolioMaintenanceUnits,
                overallOccupancyPercentage,
                totalProperties: totalRecords,
            },
        };
    }
    // 3. Delinquency Report Data
    async getDelinquencyData(params) {
        const { propertyIds, propertyId, unitId, tenantId, status, search, startDate, endDate, page, limit, sortBy, sortOrder = 'desc' } = params;
        const softDeleted = await this.getSoftDeletedIds(params.companyId);
        const activePropertyIds = (propertyId ? propertyIds.filter((id) => id === propertyId) : propertyIds).filter((id) => !softDeleted.properties.includes(id));
        if (activePropertyIds.length === 0) {
            return { invoices: [], totalRecords: 0, summary: { totalDelinquentBalance: 0, totalOriginalAmount: 0, totalDelinquentTenants: 0, totalDelinquentInvoices: 0, averageDaysLate: 0 } };
        }
        const whereClause = {
            propertyId: { in: activePropertyIds },
            ...(params.companyId ? { companyId: params.companyId } : {}),
            ...(softDeleted.invoices.length > 0 ? { id: { notIn: softDeleted.invoices } } : {}),
            ...(softDeleted.tenants.length > 0 ? { tenantId: { notIn: softDeleted.tenants } } : {}),
            tenant: {
                status: { not: 'Inactive' },
            },
        };
        if (tenantId) {
            whereClause.tenantId = tenantId;
        }
        let unitNumberToMatch = null;
        if (unitId) {
            const u = await database_1.default.unit.findUnique({
                where: { id: unitId },
                select: { id: true, unitNumber: true, propertyId: true },
            });
            if (!u || (propertyId && u.propertyId !== propertyId) || softDeleted.units.includes(unitId)) {
                return { invoices: [], totalRecords: 0, summary: { totalDelinquentBalance: 0, totalOriginalAmount: 0, totalDelinquentTenants: 0, totalDelinquentInvoices: 0, averageDaysLate: 0 } };
            }
            if (u?.unitNumber) {
                unitNumberToMatch = u.unitNumber.replace(/^unit\s*/i, '').trim();
            }
        }
        const andConditions = [];
        if (unitId) {
            andConditions.push({
                OR: [
                    { tenant: { unitId } },
                    ...(unitNumberToMatch ? [
                        { unitNumber: unitNumberToMatch },
                        { unitNumber: `Unit ${unitNumberToMatch}` },
                        { unitNumber: { contains: unitNumberToMatch } },
                    ] : []),
                ],
            });
        }
        const normalizedStatusFilter = status && status !== 'All Statuses' && status !== 'all'
            ? String(status).toLowerCase().replace(/[\s_-]/g, '')
            : '';
        if (normalizedStatusFilter === 'unpaid') {
            andConditions.push({
                status: { in: ['Sent', 'Unpaid', 'UNPAID', 'Pending', 'Draft'] },
                paidAmount: { lte: 0 },
            });
        }
        else if (normalizedStatusFilter === 'overdue') {
            andConditions.push({
                OR: [
                    { status: { in: ['Overdue', 'OVERDUE', 'Sent', 'Unpaid', 'UNPAID', 'Pending'] } },
                    { balance: { gt: 0 } },
                ],
            });
        }
        else if (normalizedStatusFilter === 'partiallypaid' || normalizedStatusFilter === 'partial') {
            andConditions.push({
                OR: [
                    { status: { in: ['Partially Paid', 'PartiallyPaid', 'PARTIAL'] } },
                    { AND: [{ paidAmount: { gt: 0 } }, { balance: { gt: 0 } }] },
                ],
            });
        }
        else if (normalizedStatusFilter) {
            andConditions.push({ status });
        }
        else {
            andConditions.push({
                OR: [
                    { status: { in: ['Unpaid', 'Overdue', 'Partially Paid', 'OVERDUE', 'UNPAID', 'PARTIAL', 'PartiallyPaid'] } },
                    { balance: { gt: 0 } },
                ],
            });
        }
        if (andConditions.length > 0) {
            whereClause.AND = andConditions;
        }
        if (startDate || endDate) {
            whereClause.dueDate = {};
            if (startDate)
                whereClause.dueDate.gte = startDate instanceof Date ? startDate.toISOString().split('T')[0] : String(startDate).split('T')[0];
            if (endDate)
                whereClause.dueDate.lte = endDate instanceof Date ? endDate.toISOString().split('T')[0] : String(endDate).split('T')[0];
        }
        const skip = (page - 1) * limit;
        let orderBy = { dueDate: sortOrder };
        if (sortBy === 'balance')
            orderBy = { balance: sortOrder };
        if (sortBy === 'amount')
            orderBy = { amount: sortOrder };
        // Fetch active units in active properties to enforce the same active-unit + tenant-unit sync as the Dashboard
        const activeUnits = await database_1.default.unit.findMany({
            where: {
                propertyId: { in: activePropertyIds },
                ...(softDeleted.units.length > 0 ? { id: { notIn: softDeleted.units } } : {}),
            },
            select: {
                id: true,
                unitNumber: true,
                propertyId: true,
            },
        });
        const activeUnitByIdMap = new Map(activeUnits.map((u) => [u.id, u]));
        const cleanUnitNumber = (val) => String(val || '').replace(/^unit\s+/i, '').toLowerCase().trim();
        const rawDelinquentInvoices = await database_1.default.invoice.findMany({
            where: whereClause,
            include: {
                tenant: {
                    include: {
                        unit: true,
                    },
                },
            },
            orderBy,
        });
        const todayMs = new Date().getTime();
        const allDelinquentInvoices = rawDelinquentInvoices.filter((inv) => {
            if (!inv.tenantId || inv.tenantId === 'default' || !inv.tenant)
                return false;
            const invUnitClean = cleanUnitNumber(inv.unitNumber);
            const matchedUnit = (inv.tenant.unitId ? activeUnitByIdMap.get(inv.tenant.unitId) : null) ||
                activeUnits.find((u) => invUnitClean &&
                    cleanUnitNumber(u.unitNumber) === invUnitClean &&
                    (!inv.propertyId || u.propertyId === inv.propertyId));
            if (!matchedUnit)
                return false;
            if (unitId && matchedUnit.id !== unitId)
                return false;
            if (inv.tenant.unitId && inv.tenant.unitId !== matchedUnit.id)
                return false;
            const amt = Number(inv.amount || 0);
            const paid = Number(inv.paidAmount || 0);
            const bal = Number(inv.balance ?? (amt - paid));
            if (bal <= 0)
                return false;
            if (normalizedStatusFilter) {
                const dueMs = inv.dueDate ? new Date(inv.dueDate).getTime() : todayMs;
                const daysLate = Math.floor(Math.max(0, todayMs - dueMs) / (1000 * 60 * 60 * 24));
                const rawSt = String(inv.status || '').toLowerCase();
                const computedStatus = paid > 0 && bal > 0
                    ? 'partiallypaid'
                    : daysLate > 0 || rawSt === 'overdue'
                        ? 'overdue'
                        : 'unpaid';
                if (normalizedStatusFilter === 'unpaid' && computedStatus !== 'unpaid')
                    return false;
                if (normalizedStatusFilter === 'overdue' && computedStatus !== 'overdue')
                    return false;
                if ((normalizedStatusFilter === 'partiallypaid' || normalizedStatusFilter === 'partial') && computedStatus !== 'partiallypaid')
                    return false;
            }
            if (search && String(search).trim()) {
                const q = String(search).trim().toLowerCase();
                const tFull = inv.tenant ? `${inv.tenant.firstName || ''} ${inv.tenant.lastName || ''}`.toLowerCase() : String(inv.tenantName || '').toLowerCase();
                const pName = String(inv.propertyName || '').toLowerCase();
                const uNum = String(inv.unitNumber || inv.tenant?.unit?.unitNumber || '').toLowerCase();
                const invStatus = String(inv.status || '').toLowerCase();
                if (!tFull.includes(q) && !pName.includes(q) && !uNum.includes(q) && !invStatus.includes(q)) {
                    return false;
                }
            }
            return true;
        });
        const dir = sortOrder === 'asc' ? 1 : -1;
        allDelinquentInvoices.sort((a, b) => {
            if (sortBy === 'tenantName') {
                const aName = `${a.tenant?.firstName || ''} ${a.tenant?.lastName || ''}`.trim() || String(a.tenantName || '');
                const bName = `${b.tenant?.firstName || ''} ${b.tenant?.lastName || ''}`.trim() || String(b.tenantName || '');
                return aName.localeCompare(bName) * dir;
            }
            if (sortBy === 'propertyName')
                return String(a.propertyName || '').localeCompare(String(b.propertyName || '')) * dir;
            if (sortBy === 'unitNumber')
                return String(a.unitNumber || '').localeCompare(String(b.unitNumber || '')) * dir;
            if (sortBy === 'rentAmount' || sortBy === 'amount')
                return (Number(a.amount || 0) - Number(b.amount || 0)) * dir;
            if (sortBy === 'paidAmount')
                return (Number(a.paidAmount || 0) - Number(b.paidAmount || 0)) * dir;
            if (sortBy === 'outstandingBalance' || sortBy === 'balance' || sortBy === 'daysLate') {
                const aBal = Number(a.balance ?? (Number(a.amount || 0) - Number(a.paidAmount || 0)));
                const bBal = Number(b.balance ?? (Number(b.amount || 0) - Number(b.paidAmount || 0)));
                if (sortBy === 'daysLate') {
                    return String(a.dueDate || '').localeCompare(String(b.dueDate || '')) * -dir;
                }
                return (aBal - bBal) * dir;
            }
            if (sortBy === 'paymentStatus')
                return String(a.status || '').localeCompare(String(b.status || '')) * dir;
            return String(a.dueDate || '').localeCompare(String(b.dueDate || '')) * dir;
        });
        const totalRecords = allDelinquentInvoices.length;
        const invoices = allDelinquentInvoices.slice(skip, skip + limit);
        let totalDelinquentBalance = 0;
        let totalOriginalAmount = 0;
        let totalDaysLateSum = 0;
        const uniqueTenantIds = new Set();
        allDelinquentInvoices.forEach((inv) => {
            const bal = Number(inv.balance ?? (Number(inv.amount || 0) - Number(inv.paidAmount || 0)));
            totalDelinquentBalance += Math.max(0, bal);
            totalOriginalAmount += Number(inv.amount || 0);
            if (inv.tenantId)
                uniqueTenantIds.add(inv.tenantId);
            else if (inv.tenantName)
                uniqueTenantIds.add(inv.tenantName);
            const dueMs = inv.dueDate ? new Date(inv.dueDate).getTime() : todayMs;
            if (todayMs > dueMs) {
                totalDaysLateSum += Math.floor((todayMs - dueMs) / (1000 * 60 * 60 * 24));
            }
        });
        const averageDaysLate = allDelinquentInvoices.length > 0
            ? Math.round(totalDaysLateSum / allDelinquentInvoices.length)
            : 0;
        return {
            invoices,
            totalRecords,
            summary: {
                totalDelinquentBalance,
                totalOriginalAmount,
                totalDelinquentTenants: uniqueTenantIds.size,
                totalDelinquentInvoices: totalRecords,
                averageDaysLate,
            },
        };
    }
    // 4. Profit & Loss Report Data
    async getProfitLossData(params) {
        const { propertyIds, propertyId, startDate, endDate } = params;
        const activePropertyIds = propertyId ? [propertyId] : propertyIds;
        if (activePropertyIds.length === 0) {
            return [];
        }
        const whereClause = {
            ...(params.companyId ? { journalEntry: { companyId: params.companyId } } : {}),
        };
        if (startDate || endDate) {
            whereClause.journalEntry = whereClause.journalEntry || {};
            whereClause.journalEntry.date = {};
            if (startDate)
                whereClause.journalEntry.date.gte = startDate;
            if (endDate)
                whereClause.journalEntry.date.lte = endDate;
        }
        try {
            const lines = await database_1.default.journalEntryLine.findMany({
                where: whereClause,
                include: {
                    account: true,
                    journalEntry: true,
                },
            });
            return lines;
        }
        catch (e) {
            console.warn('Failed to fetch journalEntryLine for P&L:', e);
            return [];
        }
    }
    // 5. Maintenance Report Data
    async getMaintenanceData(params) {
        const { propertyIds, propertyId, status, priority, search, startDate, endDate, page, limit, sortBy, sortOrder = 'desc' } = params;
        const activePropertyIds = propertyId ? [propertyId] : propertyIds;
        if (activePropertyIds.length === 0) {
            return { workOrders: [], totalRecords: 0, summary: { totalWorkOrders: 0, totalEstimatedCost: 0, totalActualCost: 0, completedCount: 0, inProgressCount: 0, openCount: 0, completionRate: 0 } };
        }
        const woWhere = {
            propertyId: { in: activePropertyIds },
            property: {
                status: { notIn: ['Inactive', 'Deleted'] },
            },
            ...(params.companyId ? { companyId: params.companyId } : {}),
        };
        const srWhere = {
            propertyId: { in: activePropertyIds },
            ...(params.companyId ? { companyId: params.companyId } : {}),
        };
        if (propertyId) {
            woWhere.propertyId = propertyId;
            srWhere.propertyId = propertyId;
        }
        if (status && status !== 'All Statuses' && status !== 'all') {
            const sf = status.toLowerCase().replace(/[\s_-]/g, '');
            let woStatusFilter;
            let srStatusFilter;
            if (sf === 'inprogress' || sf === 'inprocess') {
                woStatusFilter = 'InProgress';
                srStatusFilter = { in: ['In Progress', 'InProgress', 'in_progress', 'IN_PROGRESS'] };
            }
            else if (sf === 'assigned') {
                woStatusFilter = 'Assigned';
                srStatusFilter = { in: ['Assigned', 'assigned'] };
            }
            else if (sf === 'completed') {
                woStatusFilter = 'Completed';
                srStatusFilter = { in: ['Completed', 'completed'] };
            }
            else if (sf === 'closed') {
                woStatusFilter = 'Closed';
                srStatusFilter = { in: ['Closed', 'closed'] };
            }
            else if (sf === 'notstarted' || sf === 'open' || sf === 'new') {
                woStatusFilter = 'Open';
                srStatusFilter = { in: ['Open', 'open', 'New', 'new', 'Pending', 'Not Started'] };
            }
            else if (sf === 'rejected') {
                woStatusFilter = 'Rejected';
                srStatusFilter = { in: ['Rejected', 'rejected'] };
            }
            else if (sf === 'cancelled') {
                woStatusFilter = 'Cancelled';
                srStatusFilter = { in: ['Cancelled', 'cancelled'] };
            }
            if (woStatusFilter) {
                woWhere.status = woStatusFilter;
            }
            if (srStatusFilter) {
                srWhere.status = srStatusFilter;
            }
        }
        if (priority && priority !== 'All Priorities' && priority !== 'all') {
            const pClean = priority.trim();
            const pLower = pClean.toLowerCase();
            let woPriority = undefined;
            let srPriorities = [];
            if (pLower === 'low') {
                woPriority = 'Low';
                srPriorities = ['Low', 'low', 'LOW'];
            }
            else if (pLower === 'medium' || pLower === 'normal') {
                woPriority = 'Normal';
                srPriorities = ['Medium', 'medium', 'MEDIUM', 'Normal', 'normal', 'NORMAL'];
            }
            else if (pLower === 'high') {
                woPriority = 'High';
                srPriorities = ['High', 'high', 'HIGH'];
            }
            else if (pLower.includes('urgent') || pLower.includes('emergency')) {
                woPriority = 'Emergency';
                srPriorities = [
                    'Urgent', 'urgent', 'URGENT',
                    'Emergency', 'emergency', 'EMERGENCY',
                    'Urgent / Emergency', 'urgent / emergency',
                    'Urgent/Emergency',
                ];
            }
            if (woPriority) {
                woWhere.priority = woPriority;
            }
            if (srPriorities.length > 0) {
                srWhere.priority = { in: srPriorities };
            }
        }
        if (startDate || endDate) {
            const dateFilter = {};
            if (startDate) {
                const s = new Date(startDate);
                s.setHours(0, 0, 0, 0);
                dateFilter.gte = s;
            }
            if (endDate) {
                const e = new Date(endDate);
                e.setHours(23, 59, 59, 999);
                dateFilter.lte = e;
            }
            woWhere.createdAt = dateFilter;
            srWhere.createdAt = dateFilter;
        }
        const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(params.companyId);
        const [rawWorkOrders, rawServiceRequests] = await Promise.all([
            database_1.default.workOrder.findMany({
                where: woWhere,
                include: {
                    property: true,
                    vendor: true,
                },
            }),
            database_1.default.serviceRequest.findMany({
                where: srWhere,
            }),
        ]);
        const allWorkOrders = rawWorkOrders.filter((w) => {
            if (softDeleted.workOrders.has(w.id))
                return false;
            if (w.propertyId && (softDeleted.properties.has(w.propertyId) || softDeleted.inactiveProperties.has(w.propertyId)))
                return false;
            if (w.property && ['Inactive', 'Deleted'].includes(w.property.status))
                return false;
            if ((0, restoreBinFilter_1.isDeletedUnitRecord)(softDeleted, w.propertyId, w.unitNumber))
                return false;
            return true;
        });
        const allServiceRequests = rawServiceRequests.filter((sr) => {
            if (softDeleted.serviceRequests.has(sr.id))
                return false;
            if (sr.propertyId && (softDeleted.properties.has(sr.propertyId) || softDeleted.inactiveProperties.has(sr.propertyId)))
                return false;
            if (sr.tenantId && softDeleted.tenants.has(sr.tenantId))
                return false;
            if ((0, restoreBinFilter_1.isDeletedUnitRecord)(softDeleted, sr.propertyId, sr.unitNumber))
                return false;
            return true;
        });
        const formattedWOs = allWorkOrders.map((w) => {
            const est = Number(w.estimatedCost || 0);
            const baseAct = Number(w.actualCost || w.cost || est);
            const extra = Number(w.extraExpenses || 0) + Number(w.materialsCost || 0);
            const act = baseAct + extra;
            return {
                id: w.id,
                propertyId: w.propertyId,
                propertyName: w.property?.name || w.propertyName || 'Property',
                unitNumber: w.unitNumber || 'Unit 101',
                title: w.title,
                priority: w.priority === 'Normal' ? 'Medium' : (w.priority || 'Medium'),
                status: w.status || 'Open',
                assignedTechnician: w.assignedTechnician || w.vendor?.contactName || 'Unassigned',
                vendorName: w.vendor?.companyName || w.vendorName || 'Unassigned',
                estimatedCost: est,
                actualCost: act,
                cost: act,
                createdAt: w.createdAt,
                updatedAt: w.updatedAt,
            };
        });
        const formattedSRs = allServiceRequests.map((sr) => {
            const est = Number(sr.estimatedCost || 0);
            const baseAct = Number(sr.cost || sr.labourCost || est);
            const extra = Number(sr.extraExpenses || 0) + Number(sr.materialsCost || 0);
            const act = baseAct + extra;
            return {
                id: sr.id,
                propertyId: sr.propertyId,
                propertyName: sr.propertyName || 'Property',
                unitNumber: sr.unitNumber || 'Unit 101',
                title: sr.title,
                priority: sr.priority === 'Normal' ? 'Medium' : (sr.priority || 'Medium'),
                status: sr.status || 'Open',
                assignedTechnician: sr.assignedTechnician || sr.assignedVendorName || 'Unassigned',
                vendorName: sr.assignedVendorName || 'Unassigned',
                estimatedCost: est,
                actualCost: act,
                cost: act,
                createdAt: sr.createdAt,
                updatedAt: sr.updatedAt,
            };
        });
        const searchLower = search ? String(search).trim().toLowerCase() : '';
        const combined = [...formattedSRs, ...formattedWOs].filter((item) => {
            if (!searchLower)
                return true;
            const hay = `${item.title || ''} ${item.propertyName || ''} ${item.unitNumber || ''} ${item.assignedTechnician || ''} ${item.vendorName || ''} ${item.priority || ''} ${item.status || ''}`.toLowerCase();
            return hay.includes(searchLower);
        });
        const dir = sortOrder === 'asc' ? 1 : -1;
        combined.sort((a, b) => {
            if (sortBy === 'estimatedCost')
                return (a.estimatedCost - b.estimatedCost) * dir;
            if (sortBy === 'actualCost')
                return (a.actualCost - b.actualCost) * dir;
            if (sortBy === 'propertyName')
                return String(a.propertyName || '').localeCompare(String(b.propertyName || '')) * dir;
            if (sortBy === 'unitNumber')
                return String(a.unitNumber || '').localeCompare(String(b.unitNumber || '')) * dir;
            if (sortBy === 'issue' || sortBy === 'title')
                return String(a.title || '').localeCompare(String(b.title || '')) * dir;
            if (sortBy === 'priority')
                return String(a.priority || '').localeCompare(String(b.priority || '')) * dir;
            if (sortBy === 'status')
                return String(a.status || '').localeCompare(String(b.status || '')) * dir;
            if (sortBy === 'assignedPerson')
                return String(a.assignedTechnician || '').localeCompare(String(b.assignedTechnician || '')) * dir;
            if (sortBy === 'vendor')
                return String(a.vendorName || '').localeCompare(String(b.vendorName || '')) * dir;
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return (timeA - timeB) * dir;
        });
        let totalEstimatedCost = 0;
        let totalActualCost = 0;
        let completedCount = 0;
        let inProgressCount = 0;
        let openCount = 0;
        combined.forEach((w) => {
            totalEstimatedCost += Number(w.estimatedCost || 0);
            totalActualCost += Number(w.actualCost || w.cost || 0);
            const st = (w.status || '').toLowerCase().replace(/[\s_-]/g, '');
            if (st === 'completed' || st === 'closed')
                completedCount++;
            else if (st === 'inprogress' || st === 'assigned')
                inProgressCount++;
            else
                openCount++;
        });
        const completionRate = combined.length > 0
            ? parseFloat(((completedCount / combined.length) * 100).toFixed(1))
            : 0.0;
        const skip = (page - 1) * limit;
        const paginated = combined.slice(skip, skip + limit);
        return {
            workOrders: paginated,
            totalRecords: combined.length,
            summary: {
                totalWorkOrders: combined.length,
                totalEstimatedCost,
                totalActualCost: totalActualCost || totalEstimatedCost,
                completedCount,
                inProgressCount,
                openCount,
                completionRate,
            },
        };
    }
    // 6. Payment History Report Data
    async getPaymentHistoryData(params) {
        const { propertyIds, propertyId, unitId, tenantId, paymentMethod, status, search, startDate, endDate, page, limit, sortBy, sortOrder = 'desc', } = params;
        const softDeleted = await this.getSoftDeletedIds(params.companyId);
        const activePropertyIds = (propertyId ? propertyIds.filter((id) => id === propertyId) : propertyIds).filter((id) => !softDeleted.properties.includes(id));
        if (activePropertyIds.length === 0) {
            return {
                payments: [],
                totalRecords: 0,
                summary: {
                    totalCollectedAmount: 0,
                    fullPaidAmount: 0,
                    fullPaidCount: 0,
                    partialPaidAmount: 0,
                    partialPaidCount: 0,
                    totalTransactions: 0,
                    averageTransaction: 0,
                    methodMap: {},
                },
            };
        }
        const whereClause = {
            propertyId: { in: activePropertyIds },
            ...(softDeleted.payments.length > 0 ? { id: { notIn: softDeleted.payments } } : {}),
            ...(softDeleted.tenants.length > 0 ? { tenantId: { notIn: softDeleted.tenants } } : {}),
            property: {
                status: { notIn: ['Inactive', 'Deleted', 'Draft'] },
            },
            tenant: {
                status: { not: 'Inactive' },
            },
        };
        if (params.companyId) {
            whereClause.companyId = params.companyId;
        }
        const andConditions = [];
        if (softDeleted.units.length > 0) {
            andConditions.push({
                OR: [
                    { unitId: null },
                    { unitId: { notIn: softDeleted.units } },
                ],
            });
        }
        const emptyPaymentSummary = {
            totalCollectedAmount: 0,
            fullPaidAmount: 0,
            fullPaidCount: 0,
            partialPaidAmount: 0,
            partialPaidCount: 0,
            totalTransactions: 0,
            averageTransaction: 0,
            methodMap: {},
        };
        if (unitId) {
            if (softDeleted.units.includes(unitId)) {
                return { payments: [], totalRecords: 0, summary: emptyPaymentSummary };
            }
            if (propertyId) {
                const u = await database_1.default.unit.findUnique({ where: { id: unitId }, select: { propertyId: true } });
                if (!u || u.propertyId !== propertyId) {
                    return { payments: [], totalRecords: 0, summary: emptyPaymentSummary };
                }
            }
            andConditions.push({
                OR: [
                    { unitId },
                    { tenant: { unitId } },
                ],
            });
        }
        if (tenantId) {
            if (softDeleted.tenants.includes(tenantId)) {
                return { payments: [], totalRecords: 0, summary: emptyPaymentSummary };
            }
            whereClause.tenantId = tenantId;
        }
        if (paymentMethod && paymentMethod !== 'All Methods' && paymentMethod !== 'all') {
            const mNorm = String(paymentMethod).toLowerCase().replace(/[\s_-]/g, '');
            const methodMapLookup = {
                ach: ['ACH'],
                achdirect: ['ACH'],
                creditcard: ['CreditCard'],
                debitcard: ['DebitCard'],
                banktransfer: ['BankTransfer'],
                bankwire: ['BankTransfer'],
                wiretransfer: ['WireTransfer'],
                cash: ['Cash'],
                check: ['Check'],
                moneyorder: ['MoneyOrder'],
                zelle: ['Zelle'],
                offlinepartial: ['Offline_Partial'],
                offline: ['Offline', 'Offline_Partial'],
            };
            const matchedMethods = methodMapLookup[mNorm];
            if (!matchedMethods || matchedMethods.length === 0) {
                return { payments: [], totalRecords: 0, summary: emptyPaymentSummary };
            }
            whereClause.paymentMethod =
                matchedMethods.length === 1 ? matchedMethods[0] : { in: matchedMethods };
        }
        if (status && status !== 'All Statuses' && status !== 'all') {
            const stNorm = String(status).toLowerCase().replace(/[\s_-]/g, '');
            if (stNorm === 'partiallypaid' || stNorm === 'partial') {
                andConditions.push({
                    OR: [{ status: 'PartiallyPaid' }, { paymentMethod: 'Offline_Partial' }],
                });
            }
            else if (stNorm === 'paid' || stNorm === 'cleared' || stNorm === 'completed') {
                whereClause.status = 'Paid';
                andConditions.push({
                    paymentMethod: { not: 'Offline_Partial' },
                });
            }
            else if (stNorm === 'pending') {
                whereClause.status = 'Pending';
            }
            else if (stNorm === 'failed') {
                whereClause.status = 'Failed';
            }
            else if (stNorm === 'refunded') {
                whereClause.status = 'Refunded';
            }
            else if (stNorm === 'voided' || stNorm === 'void') {
                whereClause.status = 'Voided';
            }
            else {
                return { payments: [], totalRecords: 0, summary: emptyPaymentSummary };
            }
        }
        if (startDate || endDate) {
            const dateCond = {};
            if (startDate) {
                const s = new Date(startDate);
                s.setHours(0, 0, 0, 0);
                dateCond.gte = s;
            }
            if (endDate) {
                const e = new Date(endDate);
                e.setHours(23, 59, 59, 999);
                dateCond.lte = e;
            }
            andConditions.push({
                OR: [
                    { paidDate: dateCond },
                    { AND: [{ paidDate: null }, { dueDate: dateCond }] },
                ],
            });
        }
        if (andConditions.length > 0) {
            whereClause.AND = andConditions;
        }
        const skip = (page - 1) * limit;
        const rawAllPayments = await database_1.default.rentPayment.findMany({
            where: whereClause,
            include: {
                tenant: true,
                property: true,
                unit: true,
            },
        });
        const searchLower = search ? String(search).trim().toLowerCase() : '';
        const validAllPayments = rawAllPayments.filter((p) => {
            if (p.referenceNumber && String(p.referenceNumber).toUpperCase().startsWith('REFUND-')) {
                return false;
            }
            if (searchLower) {
                const tenantStr = p.tenant ? `${p.tenant.firstName || ''} ${p.tenant.lastName || ''}`.toLowerCase() : String(p.tenantName || '').toLowerCase();
                const propStr = String(p.property?.name || p.propertyName || '').toLowerCase();
                const unitStr = String(p.unit?.unitNumber || p.unitNumber || '').toLowerCase();
                const refStr = String(p.referenceNumber || '').toLowerCase();
                const methodStr = String(p.paymentMethod || '').toLowerCase();
                const statusStr = String(p.status || '').toLowerCase();
                if (!tenantStr.includes(searchLower) &&
                    !propStr.includes(searchLower) &&
                    !unitStr.includes(searchLower) &&
                    !refStr.includes(searchLower) &&
                    !methodStr.includes(searchLower) &&
                    !statusStr.includes(searchLower)) {
                    return false;
                }
            }
            return true;
        });
        const sortDir = sortOrder === 'asc' ? 1 : -1;
        validAllPayments.sort((a, b) => {
            if (sortBy === 'tenantName') {
                const aName = a.tenant ? `${a.tenant.firstName || ''} ${a.tenant.lastName || ''}`.trim() : String(a.tenantName || '');
                const bName = b.tenant ? `${b.tenant.firstName || ''} ${b.tenant.lastName || ''}`.trim() : String(b.tenantName || '');
                return aName.localeCompare(bName) * sortDir;
            }
            if (sortBy === 'propertyName')
                return String(a.property?.name || '').localeCompare(String(b.property?.name || '')) * sortDir;
            if (sortBy === 'unitNumber')
                return String(a.unit?.unitNumber || '').localeCompare(String(b.unit?.unitNumber || '')) * sortDir;
            if (sortBy === 'amount')
                return (Number(a.amount || 0) - Number(b.amount || 0)) * sortDir;
            if (sortBy === 'paymentMethod')
                return String(a.paymentMethod || '').localeCompare(String(b.paymentMethod || '')) * sortDir;
            if (sortBy === 'referenceNumber')
                return String(a.referenceNumber || '').localeCompare(String(b.referenceNumber || '')) * sortDir;
            if (sortBy === 'paymentStatus')
                return String(a.status || '').localeCompare(String(b.status || '')) * sortDir;
            const aTime = new Date(a.paidDate || a.createdAt || 0).getTime();
            const bTime = new Date(b.paidDate || b.createdAt || 0).getTime();
            return (aTime - bTime) * sortDir;
        });
        const payments = validAllPayments.slice(skip, skip + limit);
        let totalCollectedAmount = 0;
        let fullPaidAmount = 0;
        let fullPaidCount = 0;
        let partialPaidAmount = 0;
        let partialPaidCount = 0;
        const methodMap = {};
        validAllPayments.forEach((p) => {
            const amt = Number(p.amount || 0);
            const stNorm = String(p.status || '').toLowerCase().replace(/[\s_-]/g, '');
            const methodRaw = String(p.paymentMethod || 'Offline');
            const isPartial = stNorm === 'partiallypaid' ||
                stNorm === 'partial' ||
                methodRaw.toLowerCase().includes('partial');
            if (isPartial) {
                partialPaidAmount += amt;
                partialPaidCount += 1;
                totalCollectedAmount += amt;
                methodMap[methodRaw] = (methodMap[methodRaw] || 0) + 1;
            }
            else if (stNorm === 'paid' || stNorm === 'cleared' || stNorm === 'completed' || !stNorm) {
                fullPaidAmount += amt;
                fullPaidCount += 1;
                totalCollectedAmount += amt;
                methodMap[methodRaw] = (methodMap[methodRaw] || 0) + 1;
            }
        });
        const collectedCount = fullPaidCount + partialPaidCount;
        const averageTransaction = collectedCount > 0
            ? Math.round(totalCollectedAmount / collectedCount)
            : 0;
        return {
            payments,
            totalRecords: validAllPayments.length,
            summary: {
                totalCollectedAmount,
                fullPaidAmount,
                fullPaidCount,
                partialPaidAmount,
                partialPaidCount,
                totalTransactions: validAllPayments.length,
                averageTransaction,
                methodMap,
            },
        };
    }
    // Exports Tracking
    static inMemoryExports = [];
    async createExport(data) {
        try {
            if (database_1.default.reportExport) {
                return await database_1.default.reportExport.create({ data });
            }
        }
        catch (e) {
            console.warn('DB reportExport create failed, using in-memory store:', e);
        }
        const newEntry = {
            id: `exp-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
            ...data,
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        ReportRepository.inMemoryExports.unshift(newEntry);
        return newEntry;
    }
    async saveExport(data) {
        return this.createExport(data);
    }
    async getExports(companyId, userId, page, limit) {
        try {
            if (database_1.default.reportExport) {
                const skip = (page - 1) * limit;
                const [exports, totalRecords] = await Promise.all([
                    database_1.default.reportExport.findMany({
                        where: companyId ? { companyId } : {},
                        orderBy: { createdAt: 'desc' },
                        skip,
                        take: limit,
                    }),
                    database_1.default.reportExport.count({
                        where: companyId ? { companyId } : {},
                    }),
                ]);
                if (exports && exports.length > 0) {
                    return { exports, totalRecords };
                }
            }
        }
        catch (e) {
            console.warn('DB reportExport findMany failed, returning in-memory store:', e);
        }
        const filtered = ReportRepository.inMemoryExports.filter((item) => !companyId || !item.companyId || item.companyId === companyId);
        const skip = (page - 1) * limit;
        const paginated = filtered.slice(skip, skip + limit);
        return { exports: paginated, totalRecords: filtered.length };
    }
    async updateExportStatus(id, status, fileUrl, errorMessage) {
        try {
            if (database_1.default.reportExport) {
                return await database_1.default.reportExport.update({
                    where: { id },
                    data: {
                        status,
                        fileUrl,
                        errorMessage,
                    },
                });
            }
        }
        catch (e) {
            console.warn('DB reportExport update failed, updating in-memory store:', e);
        }
        const item = ReportRepository.inMemoryExports.find((x) => x.id === id);
        if (item) {
            item.status = status;
            if (fileUrl)
                item.fileUrl = fileUrl;
            if (errorMessage)
                item.errorMessage = errorMessage;
            item.updatedAt = new Date();
        }
        return item;
    }
}
exports.ReportRepository = ReportRepository;
