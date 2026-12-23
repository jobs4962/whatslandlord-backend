"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.dashboardController = exports.DashboardController = void 0;
const database_1 = __importDefault(require("../config/database"));
const apiResponse_1 = require("../utils/apiResponse");
const restoreBinFilter_1 = require("../utils/restoreBinFilter");
class DashboardController {
    filterCompanyExpenses(allDbExpenses, companyId, activePropertyIds, activePropertyNames) {
        if (!companyId)
            return allDbExpenses;
        return allDbExpenses.filter((e) => {
            let parsed = {};
            try {
                parsed = JSON.parse(e.description || '{}');
            }
            catch { }
            if (parsed.companyId && parsed.companyId !== companyId) {
                return false;
            }
            if (parsed.propertyId) {
                return activePropertyIds.has(parsed.propertyId);
            }
            const pName = String(parsed.propertyName || e.propertyName || '').toLowerCase().trim();
            if (pName && activePropertyNames.has(pName)) {
                return true;
            }
            return Boolean(parsed.companyId && parsed.companyId === companyId);
        });
    }
    async getMetrics(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            // Respect soft-deleted records in restore_bin
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
            // Fetch active properties, active units, and active leases for accurate revenue & pending rent sync
            const activePropertiesList = await database_1.default.property.findMany({
                where: {
                    ...(companyId ? { companyId } : {}),
                    status: { notIn: ['Inactive', 'Draft', 'Deleted'] },
                },
                select: { id: true, name: true },
            });
            const nonDeletedProperties = activePropertiesList.filter((p) => !softDeleted.properties.has(p.id));
            const totalProperties = nonDeletedProperties.length;
            const activePropertyIds = new Set(nonDeletedProperties.map((p) => p.id));
            const activePropertyNames = new Set(nonDeletedProperties.map((p) => String(p.name || '').toLowerCase().trim()).filter(Boolean));
            const activeUnitsList = await database_1.default.unit.findMany({
                where: {
                    propertyId: { in: Array.from(activePropertyIds) },
                },
                select: { id: true, unitNumber: true, propertyId: true, status: true, rentAmount: true },
            });
            const filteredActiveUnits = activeUnitsList.filter((u) => !softDeleted.units.has(u.id) && String(u.status) !== 'Deleted');
            const totalUnits = filteredActiveUnits.length;
            const occupiedUnitsList = filteredActiveUnits.filter((u) => u.status === 'Occupied');
            const occupiedUnits = occupiedUnitsList.length;
            const vacantUnits = filteredActiveUnits.filter((u) => u.status === 'Vacant').length;
            const occupancyRate = totalUnits > 0 ? Math.min(100, parseFloat(((occupiedUnits / totalUnits) * 100).toFixed(1))) : 0;
            const activeUnitByIdMap = new Map(filteredActiveUnits.map((u) => [u.id, u]));
            // Sum rentAmount per occupied unit (using its active lease if available, else unit rentAmount)
            const rawActiveLeases = await database_1.default.lease.findMany({
                where: {
                    status: 'Active',
                    property: {
                        status: { notIn: ['Inactive', 'Draft', 'Deleted'] },
                    },
                    ...(companyId ? { companyId } : {}),
                },
                select: { id: true, unitId: true, propertyId: true, tenantId: true, rentAmount: true, endDate: true },
            });
            const activeLeases = rawActiveLeases.filter((l) => (!l.propertyId || !softDeleted.properties.has(l.propertyId)) &&
                (!l.unitId || !softDeleted.units.has(l.unitId)) &&
                (!l.tenantId || !softDeleted.tenants.has(l.tenantId)));
            const monthlyRevenue = occupiedUnitsList.reduce((sum, u) => {
                const activeLease = activeLeases.find((l) => l.unitId === u.id);
                const activeRent = Number(activeLease ? (activeLease.rentAmount ?? u.rentAmount ?? 0) : (u.rentAmount ?? 0));
                return sum + activeRent;
            }, 0);
            // Pending rent from unpaid invoices (synced with Web Dashboard & Delinquency Report: active property, active unit, active tenant)
            const unpaidInvoices = await database_1.default.invoice.findMany({
                where: {
                    status: { notIn: ['Paid', 'Fully Paid', 'FullyPaid', 'Cancelled', 'Void'] },
                    ...(companyId ? { companyId } : {}),
                },
                include: {
                    tenant: {
                        select: { id: true, status: true, unitId: true },
                    },
                },
            });
            const cleanUnitNumber = (val) => String(val || '').replace(/^unit\s+/i, '').toLowerCase().trim();
            let pendingInvoicesCount = 0;
            const invoicePendingSum = unpaidInvoices.reduce((sum, inv) => {
                if (softDeleted.invoices.has(inv.id))
                    return sum;
                const propMatch = (inv.propertyId && activePropertyIds.has(inv.propertyId) && !softDeleted.properties.has(inv.propertyId)) ||
                    activePropertyNames.has(String(inv.propertyName || '').toLowerCase().trim());
                if (!propMatch)
                    return sum;
                if (!inv.tenantId || inv.tenantId === 'default' || softDeleted.tenants.has(inv.tenantId))
                    return sum;
                if (!inv.tenant || ['Inactive', 'Deleted'].includes(inv.tenant.status))
                    return sum;
                const invUnitClean = cleanUnitNumber(inv.unitNumber);
                const matchedUnit = (inv.tenant.unitId ? activeUnitByIdMap.get(inv.tenant.unitId) : null) ||
                    filteredActiveUnits.find((u) => invUnitClean &&
                        cleanUnitNumber(u.unitNumber) === invUnitClean &&
                        (!inv.propertyId || u.propertyId === inv.propertyId));
                if (!matchedUnit)
                    return sum;
                if (inv.tenant.unitId && inv.tenant.unitId !== matchedUnit.id)
                    return sum;
                const bal = inv.balance !== null && inv.balance !== undefined ? Number(inv.balance) : (Number(inv.amount) || 0) - (Number(inv.paidAmount) || 0);
                if (bal > 0) {
                    pendingInvoicesCount += 1;
                    return sum + bal;
                }
                return sum;
            }, 0);
            // Pending rent from pending payments (if any)
            const unpaidPayments = await database_1.default.rentPayment.findMany({
                where: {
                    status: 'Pending',
                    ...(companyId ? { companyId } : {}),
                },
            });
            const paymentsPendingSum = unpaidPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
            const pendingRent = invoicePendingSum > 0 ? invoicePendingSum : paymentsPendingSum;
            const allDbExpenses = await database_1.default.expense.findMany({});
            const companyExpenses = this.filterCompanyExpenses(allDbExpenses, companyId, activePropertyIds, activePropertyNames);
            const totalExpenses = companyExpenses.reduce((sum, e) => sum + (e.amount || 0), 0);
            // Open maintenance orders (both WorkOrders and ServiceRequests)
            const openWorkOrders = await database_1.default.workOrder.count({
                where: {
                    status: { in: ['Open', 'InProgress'] },
                    ...(companyId ? { companyId } : {}),
                },
            });
            const openServiceRequests = await database_1.default.serviceRequest.count({
                where: {
                    status: { in: ['Open', 'InProgress', 'In Progress', 'Pending', 'New', 'Submitted', 'Assigned'] },
                    ...(companyId ? { companyId } : {}),
                },
            });
            const openMaintenance = openWorkOrders + openServiceRequests;
            const expiryCutoff = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
            const leasesExpiringSoon = activeLeases.filter((l) => l.endDate && new Date(l.endDate) <= expiryCutoff).length;
            const computedMonthlyRevenue = monthlyRevenue > 0 ? monthlyRevenue : 0;
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    totalProperties,
                    totalUnits,
                    occupiedUnits,
                    vacantUnits,
                    occupancyRate,
                    monthlyRevenue: computedMonthlyRevenue,
                    pendingRent: pendingRent || 0,
                    pendingInvoicesCount,
                    expenses: totalExpenses || 0,
                    openMaintenance,
                    leasesExpiringSoon,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getChartData(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
            const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const months = [];
            for (let i = 5; i >= 0; i--) {
                const d = new Date();
                d.setDate(1);
                d.setMonth(d.getMonth() - i);
                months.push({
                    month: monthNames[d.getMonth()],
                    year: d.getFullYear(),
                    monthNum: d.getMonth(),
                });
            }
            const activeProps = await database_1.default.property.findMany({
                where: {
                    ...(companyId ? { companyId } : {}),
                    status: { notIn: ['Inactive', 'Draft', 'Deleted'] },
                },
                select: { id: true, name: true },
            });
            const nonDeletedProps = activeProps.filter((p) => !softDeleted.properties.has(p.id));
            const activePropertyIds = new Set(nonDeletedProps.map((p) => p.id));
            const activePropertyNames = new Set(nonDeletedProps.map((p) => String(p.name || '').toLowerCase().trim()).filter(Boolean));
            if (companyId && activePropertyIds.size === 0) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        revenueGrowth: months.map((m) => ({ month: m.month, revenue: 0 })),
                        maintenanceAnalytics: [],
                        incomeVsExpenses: months.map((m) => ({ month: m.month, income: 0, expenses: 0 })),
                        occupancyTrend: months.map((m) => ({ month: m.month, rate: 0 })),
                    },
                });
            }
            const [rawPayments, allDbExpenses, rawUnits, rawWorkOrders, rawServiceRequests] = await Promise.all([
                database_1.default.rentPayment.findMany({
                    where: {
                        status: { in: ['Paid', 'PartiallyPaid'] },
                        ...(companyId ? { companyId } : {}),
                        NOT: { referenceNumber: { startsWith: 'REFUND-' } },
                    },
                    select: {
                        id: true,
                        amount: true,
                        paidDate: true,
                        dueDate: true,
                        propertyId: true,
                        unitId: true,
                        tenantId: true,
                    },
                }),
                database_1.default.expense.findMany({}),
                database_1.default.unit.findMany({
                    where: { propertyId: { in: Array.from(activePropertyIds) } },
                    select: { id: true, status: true },
                }),
                database_1.default.workOrder.findMany({
                    where: {
                        ...(companyId ? { companyId } : {}),
                        propertyId: { in: Array.from(activePropertyIds) },
                    },
                    select: {
                        id: true,
                        vendor: { select: { serviceType: true } },
                    },
                }),
                database_1.default.serviceRequest.findMany({
                    where: {
                        ...(companyId ? { companyId } : {}),
                        propertyId: { in: Array.from(activePropertyIds) },
                    },
                    select: {
                        id: true,
                        category: true,
                    },
                }),
            ]);
            const payments = rawPayments.filter((p) => {
                if (softDeleted.payments.has(p.id))
                    return false;
                if (p.propertyId && !activePropertyIds.has(p.propertyId))
                    return false;
                if (p.unitId && softDeleted.units.has(p.unitId))
                    return false;
                if (p.tenantId && softDeleted.tenants.has(p.tenantId))
                    return false;
                return true;
            });
            const expenses = this.filterCompanyExpenses(allDbExpenses, companyId, activePropertyIds, activePropertyNames);
            // Group real payments and expenses by calendar month (0 when empty — no mock figures)
            const incomeVsExpenses = months.map((m) => {
                const incomeSum = payments
                    .filter((p) => {
                    const date = new Date(p.paidDate || p.dueDate);
                    return !isNaN(date.getTime()) && date.getMonth() === m.monthNum && date.getFullYear() === m.year;
                })
                    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
                const expenseSum = expenses
                    .filter((e) => {
                    const date = new Date(e.date || e.createdAt);
                    return !isNaN(date.getTime()) && date.getMonth() === m.monthNum && date.getFullYear() === m.year;
                })
                    .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
                return {
                    month: m.month,
                    income: Math.round(incomeSum * 100) / 100,
                    expenses: Math.round(expenseSum * 100) / 100,
                };
            });
            const revenueGrowth = incomeVsExpenses.map((m) => ({
                month: m.month,
                revenue: m.income,
            }));
            const activeUnits = rawUnits.filter((u) => !softDeleted.units.has(u.id) && String(u.status) !== 'Deleted');
            const occupiedUnitsCount = activeUnits.filter((u) => u.status === 'Occupied').length;
            const realOccupancyRate = activeUnits.length > 0 ? Math.min(100, parseFloat(((occupiedUnitsCount / activeUnits.length) * 100).toFixed(1))) : 0;
            const occupancyTrend = months.map((m) => ({
                month: m.month,
                rate: realOccupancyRate,
            }));
            const categoryCounts = {};
            rawWorkOrders.forEach((wo) => {
                if (softDeleted.workOrders.has(wo.id))
                    return;
                const cat = wo.vendor?.serviceType || 'General';
                categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
            });
            rawServiceRequests.forEach((sr) => {
                if (softDeleted.serviceRequests.has(sr.id))
                    return;
                const cat = sr.category || 'General';
                categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
            });
            const maintenanceAnalytics = Object.entries(categoryCounts).map(([category, count]) => ({
                category,
                name: category,
                count,
                value: count,
            }));
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    revenueGrowth,
                    maintenanceAnalytics,
                    incomeVsExpenses,
                    occupancyTrend,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.DashboardController = DashboardController;
exports.dashboardController = new DashboardController();
