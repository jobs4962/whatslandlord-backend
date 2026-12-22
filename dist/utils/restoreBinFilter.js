"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isDeletedUnitRecord = isDeletedUnitRecord;
exports.getSoftDeletedSets = getSoftDeletedSets;
const database_1 = __importDefault(require("../config/database"));
const cleanUnitNum = (val) => String(val || '').replace(/^unit\s+/i, '').toLowerCase().trim();
function isDeletedUnitRecord(sets, propertyId, unitNumber) {
    if (!propertyId || !unitNumber || sets.deletedUnitKeys.size === 0)
        return false;
    const cleaned = cleanUnitNum(unitNumber);
    return Boolean(cleaned && sets.deletedUnitKeys.has(`${propertyId}::${cleaned}`));
}
/**
 * Fetches soft-deleted IDs from restore_bin and inactive/deleted property IDs
 * so maintenance list/dashboard queries exclude deleted records consistently.
 */
async function getSoftDeletedSets(companyId) {
    const sets = {
        properties: new Set(),
        units: new Set(),
        deletedUnitKeys: new Set(),
        tenants: new Set(),
        leases: new Set(),
        owners: new Set(),
        invoices: new Set(),
        payments: new Set(),
        workOrders: new Set(),
        serviceRequests: new Set(),
        inactiveProperties: new Set(),
    };
    try {
        const rows = await database_1.default.$queryRawUnsafe(`SELECT entityType, entityId FROM restore_bin ${companyId ? 'WHERE companyId = ? OR companyId IS NULL' : ''}`, ...(companyId ? [companyId] : []));
        for (const r of rows || []) {
            const type = String(r.entityType || '').toLowerCase().replace(/[\s_-]/g, '');
            const id = String(r.entityId || '');
            if (!id)
                continue;
            if (type === 'property')
                sets.properties.add(id);
            else if (type === 'unit')
                sets.units.add(id);
            else if (type === 'tenant')
                sets.tenants.add(id);
            else if (type === 'lease')
                sets.leases.add(id);
            else if (type === 'owner')
                sets.owners.add(id);
            else if (type === 'invoice')
                sets.invoices.add(id);
            else if (type === 'payment' || type === 'rentpayment')
                sets.payments.add(id);
            else if (type === 'workorder')
                sets.workOrders.add(id);
            else if (type === 'servicerequest')
                sets.serviceRequests.add(id);
        }
    }
    catch {
        // restore_bin table may not exist yet; ignore safely
    }
    try {
        if (sets.units.size > 0) {
            const deletedUnits = await database_1.default.unit.findMany({
                where: { id: { in: Array.from(sets.units) } },
                select: { propertyId: true, unitNumber: true },
            });
            for (const u of deletedUnits) {
                const cleaned = cleanUnitNum(u.unitNumber);
                if (u.propertyId && cleaned) {
                    sets.deletedUnitKeys.add(`${u.propertyId}::${cleaned}`);
                }
            }
        }
    }
    catch {
        // ignore safely
    }
    try {
        const inactiveProps = await database_1.default.property.findMany({
            where: {
                ...(companyId ? { companyId } : {}),
                status: { in: ['Inactive', 'Deleted'] },
            },
            select: { id: true },
        });
        for (const p of inactiveProps) {
            sets.inactiveProperties.add(p.id);
        }
    }
    catch {
        // ignore safely
    }
    return sets;
}
