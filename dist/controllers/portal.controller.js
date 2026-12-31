"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.portalController = exports.PortalController = void 0;
const database_1 = __importDefault(require("../config/database"));
const apiResponse_1 = require("../utils/apiResponse");
const cloudinary_1 = __importDefault(require("../config/cloudinary"));
const notification_helper_1 = require("../services/notification.helper");
const billingAutomation_service_1 = require("../services/billingAutomation.service");
const restoreBinFilter_1 = require("../utils/restoreBinFilter");
const companyLimits_1 = require("../utils/companyLimits");
const tier4Billing_service_1 = require("../services/tier4Billing.service");
const smsConsentHelper_1 = require("../utils/smsConsentHelper");
class PortalController {
    // --- Helper to get tenant for logged in user ---
    async getTenantForUser(req) {
        const userEmail = req.user?.email;
        if (!userEmail)
            return null;
        return database_1.default.tenant.findFirst({
            where: { email: userEmail },
            include: {
                unit: {
                    include: {
                        property: {
                            include: {
                                owner: true,
                                company: true,
                            },
                        },
                    },
                },
                leases: {
                    include: {
                        property: {
                            include: {
                                owner: true,
                                company: true,
                            },
                        },
                        unit: true,
                    },
                    orderBy: { startDate: 'desc' },
                },
            },
        });
    }
    // --- Tenant Portal Views ---
    async getTenantLeases(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            let leases = [];
            if (tenant) {
                const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(tenant.companyId || undefined);
                const isTenantInactive = String(tenant.status || '') === 'Inactive' || softDeleted.tenants.has(tenant.id);
                if (!isTenantInactive) {
                    const rawLeases = await database_1.default.lease.findMany({
                        where: { tenantId: tenant.id },
                        include: {
                            property: {
                                include: {
                                    owner: true,
                                    company: true,
                                },
                            },
                            unit: true,
                            tenant: true,
                        },
                    });
                    leases = rawLeases.filter((l) => !(l.propertyId && (softDeleted.properties.has(l.propertyId) || softDeleted.inactiveProperties.has(l.propertyId))) &&
                        !(l.unitId && softDeleted.units.has(l.unitId)) &&
                        l.property?.status !== 'Deleted' &&
                        l.property?.status !== 'Inactive');
                    const leaseDocs = await database_1.default.tenantDocument.findMany({
                        where: {
                            tenantId: tenant.id,
                            category: { in: ['Lease', 'Leasing', 'Rental Agreement'] },
                        },
                        orderBy: { uploadedAt: 'desc' },
                    });
                    if (leaseDocs.length > 0 && leases.length > 0) {
                        leases = leases.map((l) => ({
                            ...l,
                            documentUrl: leaseDocs[0].fileUrl,
                            documentName: leaseDocs[0].name,
                            leaseDocument: leaseDocs[0],
                        }));
                    }
                }
            }
            return (0, apiResponse_1.sendSuccess)({ res, data: leases });
        }
        catch (error) {
            next(error);
        }
    }
    async getTenantLease(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            const softDeleted = tenant ? await (0, restoreBinFilter_1.getSoftDeletedSets)(tenant.companyId || undefined) : null;
            const isTenantInactive = !tenant || !softDeleted || String(tenant.status || '') === 'Inactive' || softDeleted.tenants.has(tenant.id);
            const activeLeasesForTenant = isTenantInactive
                ? []
                : (tenant.leases || []).filter((l) => !(l.propertyId && (softDeleted.properties.has(l.propertyId) || softDeleted.inactiveProperties.has(l.propertyId))) &&
                    !(l.unitId && softDeleted.units.has(l.unitId)) &&
                    l.property?.status !== 'Deleted' &&
                    l.property?.status !== 'Inactive');
            const lease = activeLeasesForTenant.length > 0 ? activeLeasesForTenant[0] : null;
            if (!lease) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: null,
                });
            }
            let documentUrl = null;
            let documentName = null;
            if (tenant) {
                const leaseDoc = await database_1.default.tenantDocument.findFirst({
                    where: {
                        tenantId: tenant.id,
                        category: { in: ['Lease', 'Leasing', 'Rental Agreement'] },
                    },
                    orderBy: { uploadedAt: 'desc' },
                });
                if (leaseDoc) {
                    documentUrl = leaseDoc.fileUrl;
                    documentName = leaseDoc.name;
                }
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: lease.id,
                    propertyName: lease.property?.name || 'Property',
                    unitNumber: lease.unit ? `Unit ${lease.unit.unitNumber}` : 'Unassigned Unit',
                    rentAmount: lease.rentAmount || 0,
                    securityDeposit: lease.depositAmount || 0,
                    leaseStart: lease.startDate ? new Date(lease.startDate).toISOString().split('T')[0] : '',
                    leaseEnd: lease.endDate ? new Date(lease.endDate).toISOString().split('T')[0] : '',
                    status: lease.status || 'Active',
                    tenantName: tenant ? `${tenant.firstName} ${tenant.lastName}` : 'Sarah Connor',
                    property: lease.property,
                    unit: lease.unit,
                    documentUrl,
                    documentName,
                    tenant: {
                        id: tenant?.id || 't-1',
                        firstName: tenant?.firstName || 'Sarah',
                        lastName: tenant?.lastName || 'Connor',
                        email: tenant?.email || 'sarah@tenant.com',
                        phone: tenant?.phone || '555-0199',
                        status: tenant?.status || 'Active',
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getTenantMetrics(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            const softDeleted = tenant ? await (0, restoreBinFilter_1.getSoftDeletedSets)(tenant.companyId || undefined) : null;
            const isTenantInactive = !tenant || !softDeleted || String(tenant.status || '') === 'Inactive' || softDeleted.tenants.has(tenant.id);
            if (isTenantInactive) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        currentRent: 0,
                        monthlyRent: 0,
                        nextDueDate: 'N/A',
                        outstandingBalance: 0,
                        activeVisitors: 0,
                        packagesWaiting: 0,
                        leaseExpiration: 'N/A',
                    },
                });
            }
            const activeTenantLeases = (tenant.leases || []).filter((l) => !(l.propertyId && (softDeleted.properties.has(l.propertyId) || softDeleted.inactiveProperties.has(l.propertyId))) &&
                !(l.unitId && softDeleted.units.has(l.unitId)) &&
                l.property?.status !== 'Deleted' &&
                l.property?.status !== 'Inactive');
            const activeLease = activeTenantLeases.length > 0 ? activeTenantLeases[0] : null;
            const leaseExpiration = activeLease?.endDate
                ? new Date(activeLease.endDate).toISOString().split('T')[0]
                : 'N/A';
            // Fetch tenant's payments to dynamically reconcile invoice balances (excluding deleted properties/units)
            const rawTenantPayments = await database_1.default.rentPayment.findMany({
                where: {
                    OR: [
                        { tenantId: tenant.id },
                        ...(tenant.unitId && !softDeleted.units.has(tenant.unitId) ? [{ unitId: tenant.unitId }] : []),
                    ],
                },
            });
            const allTenantPayments = rawTenantPayments.filter((p) => !(p.propertyId && (softDeleted.properties.has(p.propertyId) || softDeleted.inactiveProperties.has(p.propertyId))) &&
                !(p.unitId && softDeleted.units.has(p.unitId)));
            // Filter to successful/cleared payments
            const tenantPayments = allTenantPayments.filter((p) => {
                const s = String(p.status || '').toLowerCase();
                return s === 'paid' || s === 'partiallypaid' || s === 'cleared';
            });
            const rawTenantInvoices = await database_1.default.invoice.findMany({
                where: {
                    tenantId: tenant.id,
                    status: { notIn: ['Draft', 'Void', 'Cancelled'] }
                },
                orderBy: {
                    dueDate: 'asc'
                }
            });
            const allTenantInvoices = rawTenantInvoices.filter((inv) => {
                if (softDeleted.invoices.has(inv.id))
                    return false;
                if (inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId)))
                    return false;
                if ((0, restoreBinFilter_1.isDeletedUnitRecord)(softDeleted, inv.propertyId, inv.unitNumber))
                    return false;
                return true;
            });
            // Reconcile each invoice with matched payments by invoiceId or billing month
            const reconciledInvoices = allTenantInvoices.map((inv) => {
                const invMonth = String(inv.dueDate || '').slice(0, 7);
                const matchedPays = tenantPayments.filter((p) => {
                    if (p.invoiceId && p.invoiceId === inv.id)
                        return true;
                    const pMonth = String(p.dueDate || p.paidDate || '').slice(0, 7);
                    return pMonth && pMonth === invMonth;
                });
                const paidFromPayments = matchedPays.reduce((sum, p) => sum + Number(p.amount || 0), 0);
                const effectivePaid = Math.max(Number(inv.paidAmount || 0), paidFromPayments);
                const invAmount = Number(inv.amount || 0);
                const effectiveBal = Math.max(0, Math.round((invAmount - effectivePaid) * 100) / 100);
                return {
                    ...inv,
                    paidAmount: effectivePaid,
                    balance: effectiveBal,
                    isUnpaid: effectiveBal > 0,
                };
            });
            const unpaidInvoices = reconciledInvoices.filter((inv) => inv.isUnpaid);
            const outstandingBalance = Math.round(unpaidInvoices.reduce((sum, inv) => sum + inv.balance, 0) * 100) / 100;
            // The oldest unpaid invoice is the next one due
            const oldestUnpaid = unpaidInvoices[0];
            const currentRent = oldestUnpaid ? oldestUnpaid.balance : 0;
            const monthlyRent = Number(activeLease?.rentAmount ?? tenant?.unit?.rentAmount ?? 0);
            const nextDueDate = oldestUnpaid ? oldestUnpaid.dueDate : 'N/A';
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    currentRent,
                    monthlyRent,
                    nextDueDate,
                    outstandingBalance,
                    activeVisitors: 0,
                    packagesWaiting: 0,
                    leaseExpiration,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getTenantProfile(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            if (!tenant) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        id: 'none',
                        firstName: 'Tenant',
                        lastName: 'User',
                        email: req.user?.email || '',
                        phone: '',
                        unitNumber: 'N/A',
                        emergencyContact: 'N/A',
                    },
                });
            }
            const prop = tenant.unit?.property || (tenant.leases?.[0]?.property);
            const comp = prop?.company;
            const streetAddr = prop?.streetAddress || prop?.address || '';
            const cleanTenantAddress = streetAddr
                ? `${streetAddr}${prop?.city ? `, ${prop.city}` : ''}${prop?.state ? `, ${prop.state}` : ''}${prop?.zip ? ` ${prop.zip}` : ''}`
                : (tenant.unit ? `Unit ${tenant.unit.unitNumber}` : 'N/A');
            const compAddress = comp?.address || (prop ? `${prop.city || ''}, ${prop.state || ''}`.trim() : '') || 'N/A';
            const compName = comp?.name || (prop?.managementCompany && !prop.managementCompany.includes('Apex') ? prop.managementCompany : 'Divine');
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: tenant.id,
                    firstName: tenant.firstName,
                    lastName: tenant.lastName,
                    email: tenant.email,
                    phone: tenant.phone,
                    unitNumber: tenant.unit ? `Unit ${tenant.unit.unitNumber}` : 'Unassigned',
                    unitDetails: tenant.unit ? `Unit ${tenant.unit.unitNumber}` : 'Unassigned',
                    emergencyContact: tenant.emergencyName ? `${tenant.emergencyName}${tenant.emergencyPhone ? ` (${tenant.emergencyPhone})` : ''}` : 'N/A',
                    vehicles: tenant.vehicles || tenant.vehicle || null,
                    pets: tenant.pets || tenant.pet || null,
                    tenantAddress: cleanTenantAddress,
                    companyName: compName,
                    companyAddress: compAddress,
                    propertyName: prop?.name || 'Property',
                    propertyId: prop?.id,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async updateTenantProfile(req, res, next) {
        try {
            const { firstName, lastName, email, phone } = req.body;
            const userEmail = req.user?.email;
            if (!userEmail)
                throw new Error('Unauthorized');
            let tenant = await database_1.default.tenant.findFirst({
                where: { email: userEmail },
                include: { unit: true },
            });
            if (!tenant) {
                throw new Error('Tenant profile not found for logged in email.');
            }
            tenant = await database_1.default.tenant.update({
                where: { id: tenant.id },
                data: {
                    firstName: firstName || tenant.firstName,
                    lastName: lastName || tenant.lastName,
                    email: email || tenant.email,
                    phone: phone || tenant.phone,
                },
                include: { unit: true },
            });
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: tenant.id,
                    firstName: tenant.firstName,
                    lastName: tenant.lastName,
                    email: tenant.email,
                    phone: tenant.phone,
                    unitNumber: tenant.unit ? `Unit ${tenant.unit.unitNumber}` : 'Unassigned',
                    emergencyContact: 'Emergency Contact Available',
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Never load a different company's SMS history via an email-only lookup.
    async getNoticeResident(req) {
        const u = req.user;
        if (u?.roleName !== 'Tenant' || !u.companyId || !u.email)
            return null;
        const matches = await database_1.default.tenant.findMany({
            where: { companyId: u.companyId, email: u.email },
            select: { id: true, companyId: true, phone: true },
            take: 2,
        });
        return matches.length === 1 && matches[0].companyId === u.companyId ? matches[0] : null;
    }
    async getTenantSmsConsent(req, res, next) {
        try {
            const tenant = await this.getNoticeResident(req);
            if (!tenant)
                return res.status(403).json({ error: 'DENIED' });
            const status = await (0, smsConsentHelper_1.getSmsConsentStatus)(tenant.id);
            return (0, apiResponse_1.sendSuccess)({ res, data: status });
        }
        catch (error) {
            next(error);
        }
    }
    async updateTenantSmsConsent(req, res, next) {
        try {
            const tenant = await this.getNoticeResident(req);
            if (!tenant)
                return res.status(403).json({ error: 'DENIED' });
            const rawOptIn = req.body?.smsOptIn;
            if (![true, false, 'true', 'false', 1, 0, '1', '0'].includes(rawOptIn)) {
                return res.status(400).json({ error: 'INVALID_SMS_PREFERENCE' });
            }
            const optedIn = rawOptIn === true || rawOptIn === 'true' || rawOptIn === 1 || rawOptIn === '1';
            const consentSource = 'app_tenant_profile';
            await (0, smsConsentHelper_1.recordSmsConsent)({
                tenantId: tenant.id,
                companyId: tenant.companyId,
                phoneNumber: tenant.phone || null,
                optedIn,
                consentSource,
                origin: consentSource,
                residentActor: req.user,
            });
            const status = await (0, smsConsentHelper_1.getSmsConsentStatus)(tenant.id);
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: status,
                message: optedIn ? 'SMS notification preference saved.' : 'SMS notifications disabled.',
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getTenantMaintenance(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            if (!tenant) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const tenantFullName = `${tenant.firstName || ''} ${tenant.lastName || ''}`.trim();
            const whereConditions = [{ tenantId: tenant.id }];
            if (tenantFullName && tenant.unit?.unitNumber) {
                whereConditions.push({
                    tenantName: tenantFullName,
                    unitNumber: tenant.unit.unitNumber,
                    ...(tenant.unit.property?.name ? { propertyName: tenant.unit.property.name } : {}),
                    ...(tenant.companyId ? { companyId: tenant.companyId } : {}),
                });
            }
            else if (tenantFullName) {
                whereConditions.push({
                    tenantName: tenantFullName,
                    ...(tenant.companyId ? { companyId: tenant.companyId } : {}),
                });
            }
            const requests = await database_1.default.serviceRequest.findMany({
                where: {
                    OR: whereConditions,
                },
                orderBy: { createdAt: 'desc' },
            });
            // Auto-heal missing tenantId for any requests matched by name or unit
            const unlinkedIds = requests.filter((sr) => !sr.tenantId).map((sr) => sr.id);
            if (unlinkedIds.length > 0) {
                await database_1.default.serviceRequest.updateMany({
                    where: { id: { in: unlinkedIds } },
                    data: { tenantId: tenant.id },
                }).catch(() => { });
            }
            const formatted = requests.map((sr) => ({
                id: sr.id,
                title: sr.title,
                propertyName: sr.propertyName || 'Property',
                unitName: tenant.unit ? `Unit ${tenant.unit.unitNumber}` : 'Unit',
                priority: sr.priority || 'Medium',
                status: sr.status || 'Submitted',
                date: sr.createdAt ? new Date(sr.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                description: sr.description || '',
                preferredTime: sr.scheduledDate || (sr.notes?.includes('Preferred Visit:') ? sr.notes.replace('Preferred Visit:', '').trim() : null) || (sr.description?.match(/\[Preferred Visit:\s*([^\]]+)\]/)?.[1]) || 'Morning (8AM - 12PM)',
            }));
            return (0, apiResponse_1.sendSuccess)({ res, data: formatted });
        }
        catch (error) {
            next(error);
        }
    }
    async createTenantMaintenance(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            const { title, priority, description, preferredTime } = req.body;
            const propertyId = tenant?.unit?.propertyId || (await database_1.default.property.findFirst())?.id;
            if (!propertyId)
                throw new Error('No property available for maintenance request.');
            const propertyRec = await database_1.default.property.findUnique({ where: { id: propertyId } });
            const tenantName = tenant ? `${tenant.firstName} ${tenant.lastName}` : 'Tenant';
            const companyId = tenant?.companyId || req.user?.companyId || null;
            // 1. Detect category from title & description
            const textToAnalyze = `${title || ''} ${description || ''}`.toLowerCase();
            let category = 'General';
            if (textToAnalyze.includes('leak') || textToAnalyze.includes('water') || textToAnalyze.includes('drip') || textToAnalyze.includes('flood') || textToAnalyze.includes('clog') || textToAnalyze.includes('toilet') || textToAnalyze.includes('sink') || textToAnalyze.includes('pipe')) {
                category = 'Plumbing';
            }
            else if (textToAnalyze.includes('ac') || textToAnalyze.includes('hvac') || textToAnalyze.includes('heat') || textToAnalyze.includes('cooling') || textToAnalyze.includes('cold') || textToAnalyze.includes('thermostat')) {
                category = 'HVAC';
            }
            else if (textToAnalyze.includes('power') || textToAnalyze.includes('light') || textToAnalyze.includes('plug') || textToAnalyze.includes('breaker') || textToAnalyze.includes('outlet') || textToAnalyze.includes('wire') || textToAnalyze.includes('spark')) {
                category = 'Electrical';
            }
            else if (textToAnalyze.includes('disposal') || textToAnalyze.includes('dryer') || textToAnalyze.includes('washer') || textToAnalyze.includes('fridge') || textToAnalyze.includes('refrigerator') || textToAnalyze.includes('stove') || textToAnalyze.includes('oven')) {
                category = 'Appliance';
            }
            // Auto-detect emergency hazard
            let computedPriority = priority || 'Normal';
            if (textToAnalyze.includes('gas') ||
                textToAnalyze.includes('smoke') ||
                textToAnalyze.includes('fire') ||
                textToAnalyze.includes('flood') ||
                textToAnalyze.includes('spark') ||
                textToAnalyze.includes('burst pipe') ||
                textToAnalyze.includes('carbon monoxide')) {
                computedPriority = 'Emergency';
            }
            // AI Estimated Cost benchmark based on category (prevents cost 0)
            let benchmarkCost = 120;
            if (category === 'HVAC')
                benchmarkCost = 220;
            else if (category === 'Plumbing')
                benchmarkCost = 150;
            else if (category === 'Electrical')
                benchmarkCost = 160;
            else if (category === 'Appliance')
                benchmarkCost = 180;
            // 2. Auto-find matching vendor for this company & category
            const reqCategoryLower = category.toLowerCase();
            let vendor = null;
            if (companyId) {
                vendor = await database_1.default.vendor.findFirst({
                    where: { companyId, serviceType: { contains: reqCategoryLower } },
                    orderBy: { rating: 'desc' },
                });
                if (!vendor) {
                    vendor = await database_1.default.vendor.findFirst({
                        where: { companyId },
                        orderBy: { rating: 'desc' },
                    });
                }
            }
            const assignedVendorId = vendor?.id || null;
            const assignedVendorName = vendor ? vendor.companyName : null;
            const assignedTechnician = vendor ? (vendor.contactName ? `${vendor.contactName} (Lead Technician)` : 'Lead Technician') : null;
            const ticketStatus = vendor ? 'Assigned' : 'Open';
            const initialMessage = JSON.stringify([
                {
                    id: `msg-${Date.now()}`,
                    senderName: 'WhatsLandlord AI System',
                    role: 'System',
                    text: vendor
                        ? `Ticket automatically categorized as '${category}' with AI estimated cost of $${benchmarkCost}${computedPriority === 'Emergency' ? ' [EMERGENCY HAZARD FLAGGED]' : ''} and assigned to ${assignedVendorName} (${assignedTechnician}). Contractor notified.`
                        : `Ticket automatically categorized as '${category}' with AI estimated cost of $${benchmarkCost}${computedPriority === 'Emergency' ? ' [EMERGENCY HAZARD FLAGGED]' : ''}. Awaiting staff assignment by property manager.`,
                    timestamp: new Date().toLocaleString(),
                },
            ]);
            const newRequest = await database_1.default.serviceRequest.create({
                data: {
                    title: title || `${category} Repair Request`,
                    description: description || '',
                    scheduledDate: preferredTime || null,
                    notes: preferredTime ? `Preferred Visit: ${preferredTime}` : null,
                    priority: computedPriority,
                    status: ticketStatus,
                    category: category,
                    propertyId: propertyId,
                    propertyName: propertyRec?.name || 'Property',
                    unitNumber: tenant?.unit ? tenant.unit.unitNumber : '',
                    tenantId: tenant?.id || null,
                    tenantName: tenantName,
                    assignedVendorId: assignedVendorId,
                    assignedVendorName: assignedVendorName,
                    assignedTechnician: assignedTechnician,
                    estimatedCost: benchmarkCost,
                    cost: benchmarkCost,
                    companyId: companyId,
                    messages: initialMessage,
                },
            });
            if (vendor) {
                // Dispatch Notification for Maintenance Staff
                await (0, notification_helper_1.createNotification)({
                    title: 'New Maintenance Task Assigned',
                    message: `${computedPriority} priority: "${title || `${category} Repair Request`}" at ${propertyRec?.name || 'Property'} (Unit ${tenant?.unit ? tenant.unit.unitNumber : 'N/A'})`,
                    role: 'Maintenance Staff',
                    companyId: companyId,
                    targetId: newRequest.id,
                    targetUrl: '/staff/tasks',
                });
            }
            else {
                // Dispatch Notification for Property Manager when staff is needed
                await (0, notification_helper_1.createNotification)({
                    title: 'New Maintenance Request Raised',
                    message: `${computedPriority} priority: "${title || `${category} Repair Request`}" at ${propertyRec?.name || 'Property'} (Awaiting staff assignment)`,
                    role: 'Property Manager',
                    companyId: companyId,
                    targetId: newRequest.id,
                    targetUrl: '/maintenance',
                });
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                statusCode: 201,
                data: {
                    id: newRequest.id,
                    title: newRequest.title,
                    propertyName: newRequest.propertyName,
                    unitName: tenant?.unit ? `Unit ${tenant.unit.unitNumber}` : 'Unit',
                    priority: newRequest.priority,
                    status: newRequest.status,
                    category: newRequest.category,
                    assignedVendorName: newRequest.assignedVendorName,
                    assignedTechnician: newRequest.assignedTechnician,
                    date: new Date(newRequest.createdAt).toISOString().split('T')[0],
                    description: newRequest.description,
                    preferredTime: preferredTime || 'Morning (8AM - 12PM)',
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getTenantDocuments(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            if (!tenant) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const docs = await database_1.default.tenantDocument.findMany({
                where: { tenantId: tenant.id },
                orderBy: { uploadedAt: 'desc' },
            });
            const formatted = docs.map((d) => ({
                id: d.id,
                name: d.name,
                category: d.category,
                uploadedAt: d.uploadedAt ? new Date(d.uploadedAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                size: d.size || '1.5 MB',
                fileUrl: d.fileUrl,
            }));
            return (0, apiResponse_1.sendSuccess)({ res, data: formatted });
        }
        catch (error) {
            next(error);
        }
    }
    async uploadTenantDocument(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            const { name, category, size } = req.body;
            const file = req.file;
            let fileUrl = req.body.fileUrl || null;
            let fileSizeStr = size || '1.5 MB';
            if (file) {
                try {
                    fileUrl = await new Promise((resolve, reject) => {
                        const uploadStream = cloudinary_1.default.uploader.upload_stream({ folder: 'tenant-documents', resource_type: 'auto' }, (error, result) => {
                            if (error)
                                return reject(error);
                            resolve(result?.secure_url || '');
                        });
                        uploadStream.end(file.buffer);
                    });
                    const k = 1024;
                    const i = Math.floor(Math.log(file.size) / Math.log(k));
                    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
                    fileSizeStr = parseFloat((file.size / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
                }
                catch (err) {
                    console.error('Cloudinary tenant upload failed in portal:', err);
                }
            }
            const newDoc = await database_1.default.tenantDocument.create({
                data: {
                    name: name || file?.originalname || 'Tenant_Document.pdf',
                    category: category || 'Rental Agreement',
                    size: fileSizeStr,
                    fileUrl,
                    tenantId: tenant?.id || undefined,
                    companyId: tenant?.companyId || tenant?.leases?.[0]?.companyId || tenant?.unit?.property?.companyId || req.user?.companyId || undefined,
                    propertyId: tenant?.leases?.[0]?.propertyId || tenant?.unit?.propertyId || undefined,
                    unitId: tenant?.unitId || undefined,
                },
            });
            return (0, apiResponse_1.sendSuccess)({
                res,
                statusCode: 201,
                data: {
                    id: newDoc.id,
                    name: newDoc.name,
                    category: newDoc.category,
                    uploadedAt: new Date(newDoc.uploadedAt).toISOString().split('T')[0],
                    size: newDoc.size,
                    fileUrl: newDoc.fileUrl,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Helper to get properties assigned to the logged-in owner ---
    async getPropertiesForOwner(req) {
        const userEmail = req.user?.email;
        const companyId = req.user?.companyId;
        let whereClause = {};
        if (userEmail) {
            const owner = await database_1.default.owner.findFirst({
                where: companyId ? { email: userEmail, companyId } : { email: userEmail },
            });
            if (owner) {
                const softDeletedOwner = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId || owner.companyId || undefined);
                if (softDeletedOwner.owners.has(owner.id)) {
                    return [];
                }
                whereClause.ownerId = owner.id;
            }
            else if (companyId) {
                whereClause.companyId = companyId;
            }
            else {
                return [];
            }
        }
        else if (companyId) {
            whereClause.companyId = companyId;
        }
        else {
            return [];
        }
        if (companyId) {
            whereClause.companyId = companyId;
        }
        whereClause.status = { notIn: ['Inactive', 'Deleted'] };
        const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
        const props = await database_1.default.property.findMany({
            where: whereClause,
            include: { units: true, buildings: true },
        });
        return props
            .filter((p) => !softDeleted.properties.has(p.id) && !softDeleted.inactiveProperties.has(p.id))
            .map((p) => ({
            ...p,
            units: (p.units || []).filter((u) => !softDeleted.units.has(u.id)),
        }));
    }
    // --- Owner Portal Views ---
    async getOwnerFinancials(req, res, next) {
        try {
            const properties = await this.getPropertiesForOwner(req);
            const propertyIds = properties.map((p) => p.id);
            if (propertyIds.length === 0) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(req.user?.companyId);
            // 1. Fetch real rent payments (Income)
            const rawPayments = await database_1.default.rentPayment.findMany({
                where: {
                    propertyId: { in: propertyIds },
                    NOT: { referenceNumber: { startsWith: 'REFUND-' } },
                },
                include: { property: true, tenant: true },
                orderBy: { paidDate: 'desc' },
            });
            const payments = rawPayments.filter((p) => !softDeleted.payments.has(p.id) &&
                !(p.unitId && softDeleted.units.has(p.unitId)) &&
                !(p.tenantId && softDeleted.tenants.has(p.tenantId)));
            const formattedPayments = payments.map((p) => ({
                id: p.id,
                date: p.paidDate ? new Date(p.paidDate).toISOString().split('T')[0] : (p.dueDate ? new Date(p.dueDate).toISOString().split('T')[0] : new Date().toISOString().split('T')[0]),
                propertyName: p.property?.name || 'Property',
                tenantName: p.tenant ? `${p.tenant.firstName} ${p.tenant.lastName}` : 'Resident',
                category: 'Rental Income',
                type: 'Income',
                amount: p.amount,
                status: p.status || 'Cleared',
            }));
            // 2. Fetch real operating expenses linked to owner properties
            const allExpenses = await database_1.default.expense.findMany();
            const propExpenses = allExpenses.filter((e) => {
                let parsed = {};
                try {
                    parsed = JSON.parse(e.description);
                }
                catch {
                    parsed = {};
                }
                if (parsed.payeeType === 'Owner')
                    return false; // distributions are separate
                if (parsed.propertyId && propertyIds.includes(parsed.propertyId))
                    return true;
                if (parsed.propertyName && properties.some((p) => p.name && p.name.trim().toLowerCase() === String(parsed.propertyName || '').trim().toLowerCase()))
                    return true;
                return false;
            });
            const formattedExpenses = propExpenses.map((exp) => {
                let parsed = {};
                try {
                    parsed = JSON.parse(exp.description);
                }
                catch {
                    parsed = {};
                }
                const matchedProp = properties.find((p) => p.id === parsed.propertyId || (p.name && p.name.trim().toLowerCase() === String(parsed.propertyName || '').trim().toLowerCase()));
                return {
                    id: exp.id,
                    date: exp.date ? new Date(exp.date).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                    propertyName: matchedProp?.name || parsed.propertyName || 'Property Asset',
                    tenantName: parsed.vendorName || (parsed.payeeType === 'Tenant' ? 'Tenant Reimbursement' : 'Operating Vendor'),
                    category: `${exp.category || 'Utilities'} Expense`,
                    type: 'Expense',
                    amount: exp.amount,
                    status: 'Cleared',
                };
            });
            // 3. Fetch real owner distributions
            const userEmail = req.user?.email;
            const companyId = req.user?.companyId;
            let owner = null;
            if (userEmail) {
                owner = await database_1.default.owner.findFirst({
                    where: companyId ? { email: userEmail, companyId } : { email: userEmail },
                });
            }
            const distWhere = {};
            if (owner)
                distWhere.ownerId = owner.id;
            else if (companyId)
                distWhere.companyId = companyId;
            const distributions = await database_1.default.ownerDistribution.findMany({
                where: Object.keys(distWhere).length > 0 ? distWhere : (companyId ? { companyId } : {}),
                orderBy: { processedDate: 'desc' },
            });
            const formattedDistributions = distributions.map((d) => ({
                id: d.id,
                date: d.processedDate ? new Date(d.processedDate).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                propertyName: d.period || 'Portfolio Distribution',
                tenantName: 'Property Owner (Payout)',
                category: 'Owner Distribution',
                type: 'Distribution',
                amount: d.amount,
                status: d.status || 'Completed',
            }));
            // Combine and sort by date descending
            const combined = [...formattedPayments, ...formattedExpenses, ...formattedDistributions];
            combined.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
            return (0, apiResponse_1.sendSuccess)({ res, data: combined });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerDistributions(req, res, next) {
        try {
            const userEmail = req.user?.email;
            const companyId = req.user?.companyId;
            let owner = null;
            if (userEmail) {
                owner = await database_1.default.owner.findFirst({
                    where: companyId ? { email: userEmail, companyId } : { email: userEmail },
                });
            }
            const whereFilter = {};
            if (owner) {
                whereFilter.ownerId = owner.id;
            }
            else if (companyId) {
                whereFilter.companyId = companyId;
            }
            const distributions = await database_1.default.ownerDistribution.findMany({
                where: Object.keys(whereFilter).length > 0 ? whereFilter : (companyId ? { companyId } : {}),
                orderBy: { processedDate: 'desc' },
            });
            const formatted = distributions.map((d, idx) => ({
                id: d.id,
                distributionNumber: `DIST-${1000 + idx}`,
                propertyName: d.period || 'Assigned Property Asset',
                date: d.processedDate ? new Date(d.processedDate).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                amount: d.amount,
                method: 'Direct Deposit',
                status: d.status || 'Paid',
            }));
            return (0, apiResponse_1.sendSuccess)({ res, data: formatted });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerStatements(req, res, next) {
        try {
            const properties = await this.getPropertiesForOwner(req);
            const propertyIds = properties.map((p) => p.id);
            if (propertyIds.length === 0) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(req.user?.companyId);
            const rawPayments = await database_1.default.rentPayment.findMany({
                where: {
                    propertyId: { in: propertyIds },
                    NOT: { referenceNumber: { startsWith: 'REFUND-' } },
                },
            });
            const payments = rawPayments.filter((p) => !softDeleted.payments.has(p.id) &&
                !(p.unitId && softDeleted.units.has(p.unitId)) &&
                !(p.tenantId && softDeleted.tenants.has(p.tenantId)));
            // Fetch all real recorded expenses from Expense Tracker
            const allExpenses = await database_1.default.expense.findMany();
            const statements = properties.map((p) => {
                const propPayments = payments.filter((pay) => pay.propertyId === p.id);
                const income = propPayments.reduce((sum, pay) => sum + (pay.amount || 0), 0);
                // Find real operating expenses linked to this property
                const propExpenses = allExpenses.filter((e) => {
                    let parsed = {};
                    try {
                        parsed = JSON.parse(e.description);
                    }
                    catch {
                        parsed = {};
                    }
                    // Skip owner profit distributions - only include real operating/maintenance/utility expenses
                    if (parsed.payeeType === 'Owner')
                        return false;
                    if (parsed.propertyId && parsed.propertyId === p.id)
                        return true;
                    if (parsed.propertyName && p.name && parsed.propertyName.trim().toLowerCase() === p.name.trim().toLowerCase())
                        return true;
                    return false;
                });
                const totalExpenses = propExpenses.reduce((sum, exp) => sum + (exp.amount || 0), 0);
                return {
                    id: `stmt-${p.id}`,
                    period: 'Current Period',
                    propertyName: p.name,
                    openingBalance: 0,
                    totalIncome: income,
                    totalExpenses: totalExpenses,
                    netDistribution: income - totalExpenses,
                    endingBalance: 0,
                    status: 'Published',
                    generatedDate: new Date().toISOString().split('T')[0],
                };
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: statements });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerMaintenance(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const properties = await this.getPropertiesForOwner(req);
            const propertyIds = properties.map((p) => p.id);
            if (propertyIds.length === 0) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
            const srWhere = {
                propertyId: { in: propertyIds },
                ...(companyId ? { companyId } : {}),
            };
            const woWhere = {
                propertyId: { in: propertyIds },
                ...(companyId ? { companyId } : {}),
            };
            const [rawServiceRequests, rawWorkOrders] = await Promise.all([
                database_1.default.serviceRequest.findMany({
                    where: srWhere,
                    orderBy: { createdAt: 'desc' },
                }),
                database_1.default.workOrder.findMany({
                    where: woWhere,
                    include: { property: true },
                    orderBy: { createdAt: 'desc' },
                }),
            ]);
            const serviceRequests = rawServiceRequests.filter((sr) => !softDeleted.serviceRequests.has(sr.id) &&
                !(0, restoreBinFilter_1.isDeletedUnitRecord)(softDeleted, sr.propertyId, sr.unitNumber));
            const workOrders = rawWorkOrders.filter((wo) => !softDeleted.workOrders.has(wo.id) &&
                !(wo.unitId && softDeleted.units.has(wo.unitId)));
            const formattedSRs = serviceRequests.map((sr, idx) => {
                const estCost = Number(sr.estimatedCost || 0);
                const actualCost = Number(sr.cost || sr.actualCost || sr.labourCost || 0);
                const extraExpenses = Number(sr.extraExpenses || sr.extraCost || 0);
                return {
                    id: sr.id,
                    requestNumber: `#SR-${1001 + idx}`,
                    type: 'Service Request',
                    title: sr.title || 'Maintenance Request',
                    description: sr.description || '',
                    propertyId: sr.propertyId,
                    propertyName: sr.propertyName || 'Property',
                    unitNumber: sr.unitNumber || 'Unassigned',
                    tenantName: sr.tenantName || 'Resident',
                    priority: sr.priority || 'Normal',
                    status: sr.status || 'New',
                    estimatedCost: estCost,
                    actualCost: actualCost,
                    cost: actualCost,
                    extraCost: extraExpenses,
                    extraExpenses: extraExpenses,
                    date: sr.createdAt ? new Date(sr.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                    assignedVendorName: sr.assignedVendorName || sr.assignedTechnician || 'Unassigned',
                };
            });
            const formattedWOs = workOrders.map((wo, idx) => {
                const estCost = Number(wo.estimatedCost || 0);
                const actualCost = Number(wo.actualCost || wo.cost || wo.labourCost || 0);
                const extraExpenses = Number(wo.extraExpenses || wo.extraCost || 0);
                return {
                    id: wo.id,
                    requestNumber: `#WO-${1001 + idx}`,
                    type: 'Work Order',
                    title: wo.title || 'Maintenance Work Order',
                    description: wo.description || '',
                    propertyId: wo.propertyId,
                    propertyName: wo.property?.name || 'Property',
                    unitNumber: 'Unit 102',
                    tenantName: 'Resident',
                    priority: wo.priority || 'Normal',
                    status: wo.status || 'Open',
                    estimatedCost: estCost,
                    actualCost: actualCost,
                    cost: actualCost,
                    extraCost: extraExpenses,
                    extraExpenses: extraExpenses,
                    date: wo.createdAt ? new Date(wo.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                    assignedVendorName: wo.vendor?.companyName || 'Contractor',
                };
            });
            const combined = [...formattedSRs];
            formattedWOs.forEach((wo) => {
                const exists = combined.some((sr) => sr.id === wo.id || sr.title === wo.title);
                if (!exists) {
                    combined.push(wo);
                }
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: combined });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerDocuments(req, res, next) {
        try {
            const userEmail = req.user?.email;
            if (!userEmail)
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            const owner = await database_1.default.owner.findFirst({
                where: {
                    OR: [
                        { email: userEmail },
                        { email: userEmail.toLowerCase().trim() },
                        ...(req.user?.userId ? [{ id: req.user.userId }] : [])
                    ]
                }
            });
            if (!owner)
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            const docs = await database_1.default.ownerDocument.findMany({
                where: { ownerId: owner.id },
                orderBy: { uploadedAt: 'desc' },
            });
            const formatted = docs.map((d) => ({
                id: d.id,
                name: d.name,
                category: d.category,
                uploadedAt: d.uploadedAt ? new Date(d.uploadedAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                size: d.size || '1.5 MB',
                fileUrl: d.fileUrl,
            }));
            return (0, apiResponse_1.sendSuccess)({ res, data: formatted });
        }
        catch (error) {
            next(error);
        }
    }
    async uploadOwnerDocument(req, res, next) {
        try {
            const userEmail = req.user?.email;
            const owner = userEmail
                ? await database_1.default.owner.findFirst({
                    where: {
                        OR: [
                            { email: userEmail },
                            { email: userEmail.toLowerCase().trim() },
                            ...(req.user?.userId ? [{ id: req.user.userId }] : [])
                        ]
                    },
                    include: { properties: true },
                })
                : null;
            const { name, category, size } = req.body;
            const file = req.file;
            let fileUrl = req.body.fileUrl || null;
            let fileSizeStr = size || '1.5 MB';
            if (file) {
                try {
                    fileUrl = await new Promise((resolve, reject) => {
                        const uploadStream = cloudinary_1.default.uploader.upload_stream({ folder: 'owner', resource_type: 'auto' }, (error, result) => {
                            if (error)
                                return reject(error);
                            resolve(result?.secure_url || '');
                        });
                        uploadStream.end(file.buffer);
                    });
                    const k = 1024;
                    const i = Math.floor(Math.log(file.size) / Math.log(k));
                    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
                    fileSizeStr = parseFloat((file.size / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
                }
                catch (err) {
                    console.error('Cloudinary owner upload failed in portal:', err);
                }
            }
            const newDoc = await database_1.default.ownerDocument.create({
                data: {
                    name: name || file?.originalname || 'Owner_Document.pdf',
                    category: category || 'Statements',
                    size: fileSizeStr,
                    fileUrl,
                    companyId: owner?.companyId || owner?.properties?.[0]?.companyId || req.user?.companyId || undefined,
                    ownerId: owner?.id || req.body?.ownerId || undefined,
                    propertyId: owner?.properties?.[0]?.id || req.body?.propertyId || undefined,
                },
            });
            return (0, apiResponse_1.sendSuccess)({
                res,
                statusCode: 201,
                data: {
                    id: newDoc.id,
                    name: newDoc.name,
                    category: newDoc.category,
                    uploadedAt: new Date(newDoc.uploadedAt).toISOString().split('T')[0],
                    size: newDoc.size,
                    fileUrl: newDoc.fileUrl,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerMessages(req, res, next) {
        try {
            const userEmail = req.user?.email;
            if (!userEmail)
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            const owner = await database_1.default.owner.findFirst({ where: { email: userEmail } });
            if (!owner)
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            const msgs = await database_1.default.ownerMessage.findMany({
                where: {
                    OR: [
                        { recipient: { contains: owner.name } },
                        { sender: { contains: owner.name } }
                    ]
                },
                orderBy: { createdAt: 'desc' },
            });
            const formatted = msgs.map((m) => ({
                id: m.id,
                sender: m.sender,
                recipient: m.recipient,
                subject: m.subject,
                body: m.body,
                timestamp: m.createdAt ? new Date(m.createdAt).toISOString() : new Date().toISOString(),
            }));
            return (0, apiResponse_1.sendSuccess)({ res, data: formatted });
        }
        catch (error) {
            next(error);
        }
    }
    async composeOwnerMessage(req, res, next) {
        try {
            const userEmail = req.user?.email;
            const owner = userEmail ? await database_1.default.owner.findFirst({ where: { email: userEmail } }) : null;
            const { sender, recipient, subject, body } = req.body;
            const newMsg = await database_1.default.ownerMessage.create({
                data: {
                    sender: sender || (owner ? `${owner.name} (Owner)` : 'Owner User'),
                    recipient: recipient || 'Property Manager',
                    subject: subject || 'General Inquiry',
                    body: body || '',
                },
            });
            return (0, apiResponse_1.sendSuccess)({
                res,
                statusCode: 201,
                data: {
                    id: newMsg.id,
                    sender: newMsg.sender,
                    recipient: newMsg.recipient,
                    subject: newMsg.subject,
                    body: newMsg.body,
                    timestamp: new Date(newMsg.createdAt).toISOString(),
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerProfile(req, res, next) {
        try {
            const userEmail = req.user?.email;
            let owner = userEmail ? await database_1.default.owner.findFirst({ where: { email: userEmail } }) : null;
            if (!owner) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        id: 'owner-none',
                        firstName: 'Owner',
                        lastName: 'User',
                        email: userEmail || '',
                        phone: '',
                        streetAddress: '',
                        bankName: 'N/A',
                        accountNumber: 'N/A',
                        payoutStatus: 'Pending',
                    },
                });
            }
            const [firstName = '', ...lastNameParts] = (owner.name || '').split(' ');
            const lastName = lastNameParts.join(' ');
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: owner.id,
                    firstName: firstName || 'Owner',
                    lastName: lastName || 'User',
                    email: owner.email,
                    phone: owner.phone || '',
                    streetAddress: owner.streetAddress || '',
                    bankName: 'Checking Account',
                    accountNumber: 'XXXX-XXXX-9822',
                    payoutStatus: 'Verified',
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async updateOwnerProfile(req, res, next) {
        try {
            const userEmail = req.user?.email;
            const { firstName, lastName, email, phone, streetAddress, bankName, accountNumber } = req.body;
            const inputName = [firstName, lastName].filter(Boolean).join(' ');
            let owner = userEmail ? await database_1.default.owner.findFirst({ where: { email: userEmail } }) : null;
            if (!owner) {
                throw new Error('Owner profile not found for logged in user email.');
            }
            owner = await database_1.default.owner.update({
                where: { id: owner.id },
                data: {
                    name: inputName || owner.name,
                    email: email || owner.email,
                    phone: phone || owner.phone,
                    streetAddress: streetAddress || owner.streetAddress,
                },
            });
            const [resFirstName = '', ...resLastNameParts] = (owner.name || '').split(' ');
            const resLastName = resLastNameParts.join(' ');
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: owner.id,
                    firstName: resFirstName || 'Owner',
                    lastName: resLastName || 'User',
                    email: owner.email,
                    phone: owner.phone,
                    streetAddress: owner.streetAddress,
                    bankName: bankName || 'Checking Account',
                    accountNumber: accountNumber || 'XXXX-XXXX-9822',
                    payoutStatus: 'Verified',
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerReports(req, res, next) {
        try {
            const properties = await this.getPropertiesForOwner(req);
            const propertyIds = properties.map((p) => p.id);
            if (propertyIds.length === 0) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: { revenue: 0, expenses: 0, occupancy: 0, distribution: 0 },
                });
            }
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(req.user?.companyId);
            // Real rental revenue
            const rawPayments = await database_1.default.rentPayment.findMany({
                where: {
                    propertyId: { in: propertyIds },
                    NOT: { referenceNumber: { startsWith: 'REFUND-' } },
                },
            });
            const payments = rawPayments.filter((p) => !softDeleted.payments.has(p.id) &&
                !(p.unitId && softDeleted.units.has(p.unitId)) &&
                !(p.tenantId && softDeleted.tenants.has(p.tenantId)));
            const revenue = payments.reduce((sum, p) => sum + (p.amount || 0), 0);
            // Real property operating expenses
            const allExpenses = await database_1.default.expense.findMany();
            const propExpenses = allExpenses.filter((e) => {
                let parsed = {};
                try {
                    parsed = JSON.parse(e.description);
                }
                catch {
                    parsed = {};
                }
                if (parsed.payeeType === 'Owner')
                    return false;
                if (parsed.propertyId && propertyIds.includes(parsed.propertyId))
                    return true;
                if (parsed.propertyName && properties.some((p) => p.name && p.name.trim().toLowerCase() === String(parsed.propertyName || '').trim().toLowerCase()))
                    return true;
                return false;
            });
            const expenses = propExpenses.reduce((sum, exp) => sum + (exp.amount || 0), 0);
            // Real Occupancy Rate
            const totalUnits = properties.reduce((sum, p) => sum + Math.max(p.unitsCount || 0, p.units?.length || 0, 1), 0);
            const activeUnitsCount = properties.reduce((sum, p) => {
                const rawUnits = p.units || [];
                return sum + rawUnits.filter((u) => u.status === 'Occupied').length;
            }, 0);
            const occupancy = totalUnits > 0 ? Math.min(100, Math.max(0, Math.round((activeUnitsCount / totalUnits) * 100))) : 0;
            // Real Distribution
            const userEmail = req.user?.email;
            const companyId = req.user?.companyId;
            let owner = null;
            if (userEmail) {
                owner = await database_1.default.owner.findFirst({
                    where: companyId ? { email: userEmail, companyId } : { email: userEmail },
                });
            }
            const distWhere = {};
            if (owner)
                distWhere.ownerId = owner.id;
            else if (companyId)
                distWhere.companyId = companyId;
            const distributions = await database_1.default.ownerDistribution.findMany({
                where: Object.keys(distWhere).length > 0 ? distWhere : (companyId ? { companyId } : {}),
            });
            const distribution = distributions.length > 0
                ? distributions.reduce((sum, d) => sum + (d.amount || 0), 0)
                : Math.max(0, revenue - expenses);
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    revenue,
                    expenses,
                    occupancy,
                    distribution,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getOwnerMetrics(req, res, next) {
        try {
            const properties = await this.getPropertiesForOwner(req);
            const propertyIds = properties.map((p) => p.id);
            if (propertyIds.length === 0) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        monthlyIncome: 0,
                        monthlyExpenses: 0,
                        netDistribution: 0,
                        netIncome: 0,
                        totalProperties: 0,
                        occupancyRate: 0,
                        totalUnits: 0,
                        activeLeases: 0,
                        pendingMaintenance: 0,
                    },
                });
            }
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(req.user?.companyId);
            // Real rental revenue
            const rawPayments = await database_1.default.rentPayment.findMany({
                where: {
                    propertyId: { in: propertyIds },
                    NOT: { referenceNumber: { startsWith: 'REFUND-' } },
                },
            });
            const payments = rawPayments.filter((p) => !softDeleted.payments.has(p.id) &&
                !(p.unitId && softDeleted.units.has(p.unitId)) &&
                !(p.tenantId && softDeleted.tenants.has(p.tenantId)));
            const monthlyIncome = payments.reduce((sum, p) => sum + (p.amount || 0), 0);
            // Real operating expenses
            const allExpenses = await database_1.default.expense.findMany();
            const propExpenses = allExpenses.filter((e) => {
                let parsed = {};
                try {
                    parsed = JSON.parse(e.description);
                }
                catch {
                    parsed = {};
                }
                if (parsed.payeeType === 'Owner')
                    return false;
                if (parsed.propertyId && propertyIds.includes(parsed.propertyId))
                    return true;
                if (parsed.propertyName && properties.some((p) => p.name && p.name.trim().toLowerCase() === String(parsed.propertyName || '').trim().toLowerCase()))
                    return true;
                return false;
            });
            const monthlyExpenses = propExpenses.reduce((sum, exp) => sum + (exp.amount || 0), 0);
            const netDistribution = monthlyIncome - monthlyExpenses;
            const totalProperties = properties.length;
            const totalUnits = properties.reduce((sum, p) => sum + Math.max(p.unitsCount || 0, p.units?.length || 0, 1), 0);
            const activeUnitsCount = properties.reduce((sum, p) => {
                const rawUnits = p.units || [];
                return sum + rawUnits.filter((u) => u.status === 'Occupied').length;
            }, 0);
            const computedOccupancy = totalUnits > 0 ? Math.min(100, Math.max(0, Math.round((activeUnitsCount / totalUnits) * 100))) : 0;
            const pendingWorkOrders = await database_1.default.workOrder.count({
                where: {
                    propertyId: { in: propertyIds },
                    status: { in: ['Open', 'InProgress'] },
                },
            });
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    monthlyIncome,
                    monthlyExpenses,
                    netDistribution,
                    netIncome: netDistribution,
                    totalProperties,
                    occupancyRate: computedOccupancy,
                    totalUnits,
                    activeLeases: activeUnitsCount,
                    pendingMaintenance: pendingWorkOrders,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Super Admin Portal Views ---
    async getSuperAdminBilling(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            if (companyId) {
                const company = await database_1.default.company.findUnique({ where: { id: companyId } });
                if (company) {
                    await (0, tier4Billing_service_1.syncCompanyPendingOverageInvoice)(companyId).catch(() => { });
                    const [usage, matchingPlan, pendingInvoices, recentPaid] = await Promise.all([
                        (0, companyLimits_1.getCompanyUsageSummary)(companyId),
                        (0, companyLimits_1.findMatchingSaaSPlan)(company.planName),
                        database_1.default.saaSInvoice.findMany({
                            where: { companyId, status: 'Pending' },
                            orderBy: { dueDate: 'asc' },
                            take: 5,
                        }),
                        database_1.default.saaSInvoice.findFirst({
                            where: { companyId, status: 'Paid' },
                            orderBy: { paidDate: 'desc' },
                        }),
                    ]);
                    const pType = String(company.planType || 'MONTHLY').toUpperCase();
                    const isTrial = pType === 'FREE_TRIAL';
                    const isYearly = pType === 'YEARLY';
                    const isTier4 = Boolean(usage?.isTier4);
                    let dynamicPrice = 0;
                    if (!isTrial) {
                        if (matchingPlan) {
                            dynamicPrice = isYearly
                                ? Number(matchingPlan.yearlyPrice ?? (0, companyLimits_1.roundCents)(matchingPlan.price * 12))
                                : Number(matchingPlan.price || 0);
                        }
                        else {
                            dynamicPrice = isYearly ? 120 : 15;
                        }
                    }
                    const effectiveMaxProps = usage?.maxProperties ?? company.maxProperties ?? 999999;
                    const effectiveMaxUnits = usage?.maxUnits ?? company.maxUnits ?? 999999;
                    const propLabel = effectiveMaxProps >= 999999 ? 'Unlimited Properties' : `${effectiveMaxProps} Properties`;
                    const unitLabel = effectiveMaxUnits >= 999999 ? 'Unlimited Units' : `${effectiveMaxUnits} Units`;
                    return (0, apiResponse_1.sendSuccess)({
                        res,
                        data: {
                            planName: company.planName,
                            planType: company.planType,
                            price: (0, companyLimits_1.roundCents)(dynamicPrice),
                            monthlyBasePrice: matchingPlan ? Number(matchingPlan.price || 0) : dynamicPrice,
                            yearlyPrice: matchingPlan ? Number(matchingPlan.yearlyPrice ?? 0) : 0,
                            billingCycle: isTrial ? '14-Day Free Trial' : isYearly ? 'Annual' : 'Monthly',
                            nextInvoice: company.planEndsAt || company.trialEndsAt || null,
                            usageLimit: `${propLabel} • ${unitLabel}`,
                            paymentMethod: isTrial ? 'No Card Required (Free Trial)' : 'Authorize.Net Hosted Gateway',
                            maxProperties: effectiveMaxProps,
                            maxUnits: effectiveMaxUnits,
                            currentProperties: usage?.currentProperties ?? 0,
                            currentUnits: usage?.currentUnits ?? 0,
                            isTier4,
                            extraProperties: usage?.extraProperties ?? 0,
                            overageRatePerProperty: usage?.overageRatePerProperty ?? 1,
                            includedUnits: effectiveMaxUnits,
                            extraUnits: 0,
                            overageRatePerUnit: 0,
                            monthlyOverageAmount: usage?.monthlyOverageAmount ?? 0,
                            pendingInvoices: pendingInvoices || [],
                            lastPaidAt: recentPaid?.paidDate || null,
                        },
                    });
                }
            }
            const plan = await database_1.default.subscriptionPlan.findFirst();
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: plan || {
                    planName: 'Tier 1',
                    price: 15,
                    billingCycle: 'Monthly',
                    nextInvoice: null,
                    usageLimit: '10 Properties • 10 Units',
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getSuperAdminSecurity(req, res, next) {
        try {
            const policy = await database_1.default.securityPolicy.findFirst();
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: policy || {
                    mfaRequired: true,
                    sessionTimeout: 30,
                    passwordPolicy: 'Strong (min 10 chars, symbols)',
                    ipWhitelist: '192.168.1.0/24',
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getSuperAdminAuditLogs(req, res, next) {
        try {
            const logs = await database_1.default.auditLog.findMany({
                include: {
                    user: true,
                },
                orderBy: { timestamp: 'desc' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: logs });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Collections & Other Operations ---
    async getCollectionPaymentPlans(req, res, next) {
        try {
            const plans = await database_1.default.paymentPlan.findMany({
                include: {
                    tenant: true,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: plans });
        }
        catch (error) {
            next(error);
        }
    }
    async createCollectionPaymentPlan(req, res, next) {
        try {
            const { tenantId, totalAmount, frequency } = req.body;
            const plan = await database_1.default.paymentPlan.create({
                data: {
                    tenantId,
                    totalAmount: parseFloat(totalAmount),
                    frequency,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: plan });
        }
        catch (error) {
            next(error);
        }
    }
    async getCrmLeads(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            if (!companyId) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const leads = await database_1.default.crmLead.findMany({
                where: { companyId },
                orderBy: { createdAt: 'desc' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: leads });
        }
        catch (error) {
            next(error);
        }
    }
    async createCrmLead(req, res, next) {
        try {
            const { id, name, firstName, lastName, email, phone, source, budget, moveInDate, priority, assignedAgent, notes, property, companyId, status } = req.body;
            const userCompanyId = req.user?.companyId;
            let resolvedCompanyId = companyId || userCompanyId;
            if (!resolvedCompanyId && property) {
                const prop = await database_1.default.property.findFirst({
                    where: { name: property },
                    select: { companyId: true },
                });
                if (prop?.companyId) {
                    resolvedCompanyId = prop.companyId;
                }
            }
            if (id) {
                const existing = await database_1.default.crmLead.findUnique({
                    where: { id },
                });
                if (existing) {
                    const lead = await database_1.default.crmLead.update({
                        where: { id },
                        data: {
                            name: name || undefined,
                            email: email || undefined,
                            phone: phone || undefined,
                            source: source || undefined,
                            status: status || undefined,
                            budget: budget !== undefined ? (budget ? Number(budget) : null) : undefined,
                            moveInDate: moveInDate !== undefined ? moveInDate : undefined,
                            priority: priority || undefined,
                            assignedAgent: assignedAgent !== undefined ? assignedAgent : undefined,
                            notes: notes !== undefined ? notes : undefined,
                            property: property !== undefined ? property : undefined,
                            companyId: resolvedCompanyId || undefined,
                        },
                    });
                    return (0, apiResponse_1.sendSuccess)({ res, data: lead });
                }
            }
            const resolvedName = name || [firstName, lastName].filter(Boolean).join(' ') || 'Unnamed Lead';
            const resolvedSource = source || 'Portal';
            const lead = await database_1.default.crmLead.create({
                data: {
                    name: resolvedName,
                    email: email || 'lead@example.com',
                    phone: phone || 'N/A',
                    source: resolvedSource,
                    status: status || 'New',
                    budget: budget ? Number(budget) : null,
                    moveInDate: moveInDate || null,
                    priority: priority || 'Medium',
                    assignedAgent: assignedAgent || null,
                    notes: notes || null,
                    property: property || null,
                    companyId: resolvedCompanyId || null,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: lead });
        }
        catch (error) {
            next(error);
        }
    }
    async getScreeningReports(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            if (!companyId) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            const reports = await database_1.default.screeningReport.findMany({
                where: { companyId },
                include: {
                    tenant: {
                        include: {
                            unit: {
                                include: {
                                    property: true,
                                },
                            },
                        },
                    },
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: reports });
        }
        catch (error) {
            next(error);
        }
    }
    async getScreeningReportById(req, res, next) {
        try {
            const id = req.params.id;
            const report = await database_1.default.screeningReport.findUnique({
                where: { id },
                include: {
                    tenant: {
                        include: {
                            unit: {
                                include: {
                                    property: true,
                                },
                            },
                        },
                    },
                },
            });
            if (!report) {
                return res.status(404).json({
                    success: false,
                    error: {
                        code: 'NOT_FOUND',
                        message: 'Screening report not found.',
                    },
                });
            }
            return (0, apiResponse_1.sendSuccess)({ res, data: report });
        }
        catch (error) {
            next(error);
        }
    }
    async createScreeningReport(req, res, next) {
        try {
            let { tenantId, firstName, lastName, email, phoneNumber, phone, unitId, creditScore, criminalPass, evictionPass, status, unitNumber, propertyName } = req.body;
            const companyId = req.user?.companyId;
            if (!unitId && unitNumber && unitNumber !== 'TBD' && unitNumber !== 'N/A') {
                const cleanUnit = String(unitNumber).replace(/^Unit\s+/i, '').trim();
                const foundUnit = await database_1.default.unit.findFirst({
                    where: {
                        unitNumber: cleanUnit,
                        ...(companyId ? { property: { companyId } } : {}),
                        ...(propertyName && propertyName !== 'Unknown Property' && propertyName !== 'N/A'
                            ? { property: { name: { contains: propertyName } } }
                            : {}),
                    },
                });
                if (foundUnit) {
                    unitId = foundUnit.id;
                }
            }
            if (!unitId && propertyName && propertyName !== 'Unknown Property' && propertyName !== 'N/A') {
                const foundPropUnit = await database_1.default.unit.findFirst({
                    where: {
                        property: {
                            name: { contains: propertyName },
                            ...(companyId ? { companyId } : {}),
                        },
                    },
                });
                if (foundPropUnit) {
                    unitId = foundPropUnit.id;
                }
            }
            if (!tenantId && email) {
                let tenant = await database_1.default.tenant.findUnique({
                    where: { email },
                });
                if (!tenant) {
                    tenant = await database_1.default.tenant.create({
                        data: {
                            firstName: firstName || 'Unnamed',
                            lastName: lastName || 'Tenant',
                            email,
                            phone: phoneNumber || phone || 'N/A',
                            unitId: unitId || null,
                            status: 'Pending',
                            companyId,
                        },
                    });
                }
                tenantId = tenant.id;
            }
            if (!tenantId) {
                return res.status(400).json({
                    success: false,
                    error: {
                        code: 'BAD_REQUEST',
                        message: 'tenantId or email is required to create a screening report',
                    },
                });
            }
            if (tenantId && unitId) {
                await database_1.default.tenant.update({
                    where: { id: tenantId },
                    data: { unitId },
                });
            }
            const parsedCreditScore = parseInt(creditScore);
            const finalCreditScore = isNaN(parsedCreditScore) ? 0 : parsedCreditScore;
            const report = await database_1.default.screeningReport.create({
                data: {
                    tenantId,
                    creditScore: finalCreditScore,
                    criminalPass: criminalPass ?? true,
                    evictionPass: evictionPass ?? true,
                    status: status || 'Pending Documents',
                    companyId,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: report });
        }
        catch (error) {
            next(error);
        }
    }
    async getViolations(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            if (!companyId) {
                return (0, apiResponse_1.sendSuccess)({ res, data: [] });
            }
            // Safe query with inner relation check to exclude orphaned violations whose unit/property was deleted
            const violations = await database_1.default.violation.findMany({
                where: {
                    companyId,
                    unit: {
                        property: {
                            status: { notIn: ['Inactive', 'Deleted'] },
                        },
                    },
                },
                include: {
                    unit: {
                        include: { property: true },
                    },
                },
                orderBy: { createdAt: 'desc' },
            }).catch(async (err) => {
                console.warn('Violations findMany with relation failed, falling back to safe query:', err?.message);
                // Fallback: fetch raw violations and match against existing active units
                const rawViolations = await database_1.default.violation.findMany({
                    where: { companyId },
                    orderBy: { createdAt: 'desc' },
                });
                const unitIds = [...new Set(rawViolations.map((v) => v.unitId).filter(Boolean))];
                const units = await database_1.default.unit.findMany({
                    where: {
                        id: { in: unitIds },
                        property: {
                            status: { notIn: ['Inactive', 'Deleted'] },
                        },
                    },
                    include: { property: true },
                });
                const unitMap = new Map(units.map((u) => [u.id, u]));
                return rawViolations
                    .filter((v) => unitMap.has(v.unitId))
                    .map((v) => ({
                    ...v,
                    unit: unitMap.get(v.unitId),
                }));
            });
            const formatted = (violations || []).map((v) => ({
                ...v,
                violationCode: v.title,
                propertyName: v.unit?.property?.name || 'Building Asset',
                propertyId: v.unit?.property?.id,
                unitNumber: v.unit?.unitNumber || 'Building Wide',
                property: v.unit?.property,
            }));
            return (0, apiResponse_1.sendSuccess)({ res, data: formatted });
        }
        catch (error) {
            next(error);
        }
    }
    async createViolation(req, res, next) {
        try {
            const { unitId, title, description, fineAmount } = req.body;
            const companyId = req.user?.companyId;
            const violation = await database_1.default.violation.create({
                data: {
                    unitId,
                    title,
                    description,
                    fineAmount: parseFloat(fineAmount || '0'),
                    companyId,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: violation });
        }
        catch (error) {
            next(error);
        }
    }
    async syncNycDobViolations(req, res, next) {
        try {
            const bin = req.query.bin || req.body?.bin || '';
            const cleanBin = bin.trim();
            if (!cleanBin) {
                return (0, apiResponse_1.sendSuccess)({ res, data: { syncedCount: 0, violations: [] }, message: 'BIN parameter is required.' });
            }
            let companyId = req.user?.companyId;
            if (!companyId) {
                const firstCompany = await database_1.default.company.findFirst();
                companyId = firstCompany?.id;
            }
            const { nycDobService } = await Promise.resolve().then(() => __importStar(require('../services/nycDob.service')));
            const results = await nycDobService.fetchViolationsByBin(cleanBin);
            // Persist to DB (Match target Property by BIN or Real Street Address)
            if (results.length > 0) {
                try {
                    const firstRes = results[0];
                    const streetName = (firstRes?.street || '').trim();
                    const houseNum = (firstRes?.houseNumber || '').trim();
                    const fullRealAddress = (houseNum && streetName) ? `${houseNum} ${streetName}` : (streetName || '');
                    // Find target property by exact nycBin or exact street address match (no loose contains)
                    let targetProperty = await database_1.default.property.findFirst({
                        where: {
                            ...(companyId ? { companyId } : {}),
                            OR: [
                                { nycBin: cleanBin },
                                ...(fullRealAddress ? [
                                    { address: { equals: `${fullRealAddress}, New York, NY` } },
                                    { streetAddress: { equals: fullRealAddress } },
                                ] : []),
                            ],
                        },
                    });
                    if (targetProperty) {
                        if (!targetProperty.nycBin) {
                            await database_1.default.property.update({
                                where: { id: targetProperty.id },
                                data: { nycBin: cleanBin },
                            });
                        }
                    }
                    else {
                        let owner = await database_1.default.owner.findFirst({
                            where: companyId ? { companyId } : {},
                        });
                        if (!owner) {
                            owner = await database_1.default.owner.create({
                                data: {
                                    name: 'NYC Asset Management',
                                    email: `owner-${Date.now()}@nycproperties.com`,
                                    phone: '212-555-0199',
                                    companyId,
                                },
                            });
                        }
                        const autoPropName = fullRealAddress ? fullRealAddress : `NYC Property (BIN ${cleanBin})`;
                        targetProperty = await database_1.default.property.create({
                            data: {
                                name: autoPropName,
                                type: 'Commercial',
                                ownerId: owner.id,
                                nycBin: cleanBin,
                                address: fullRealAddress ? `${fullRealAddress}, New York, NY` : `BIN ${cleanBin}, New York, NY`,
                                streetAddress: fullRealAddress || `BIN ${cleanBin}`,
                                city: 'New York',
                                state: 'NY',
                                country: 'USA',
                                zip: '10001',
                                yearBuilt: 1990,
                                squareFootage: 25000,
                                purchasePrice: 5000000,
                                currentValue: 7500000,
                                companyId,
                            },
                        });
                    }
                    let targetUnit = await database_1.default.unit.findFirst({
                        where: { propertyId: targetProperty.id },
                    });
                    if (!targetUnit) {
                        let building = await database_1.default.building.findFirst({
                            where: { propertyId: targetProperty.id },
                        });
                        if (!building) {
                            building = await database_1.default.building.create({
                                data: {
                                    propertyId: targetProperty.id,
                                    name: 'Main Building',
                                    floors: 6,
                                },
                            });
                        }
                        targetUnit = await database_1.default.unit.create({
                            data: {
                                propertyId: targetProperty.id,
                                buildingId: building.id,
                                unitNumber: 'Building Wide',
                                floor: 1,
                                bedrooms: 0,
                                bathrooms: 1,
                                squareFootage: 2500,
                                rentAmount: 0,
                                securityDeposit: 0,
                                availabilityDate: new Date(),
                                status: 'Occupied',
                            },
                        });
                    }
                    // Persist violations into DB for THIS target property (UPSERT Mode)
                    for (const item of results.slice(0, 100)) {
                        const existing = await database_1.default.violation.findFirst({
                            where: {
                                companyId,
                                title: item.violationNumber,
                            },
                        });
                        if (!existing) {
                            await database_1.default.violation.create({
                                data: {
                                    companyId,
                                    unitId: targetUnit.id,
                                    title: item.violationNumber,
                                    description: item.description,
                                    fineAmount: item.severity === 'Critical' ? 500 : 250,
                                    status: item.status,
                                },
                            });
                        }
                        else {
                            // Update status and description if changed in NYC Open Data, ensuring unitId is valid
                            await database_1.default.violation.update({
                                where: { id: existing.id },
                                data: {
                                    unitId: targetUnit.id,
                                    status: item.status,
                                    description: item.description,
                                },
                            });
                        }
                    }
                }
                catch (dbErr) {
                    console.error('Error persisting violations to DB:', dbErr);
                }
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    syncedCount: results.length,
                    violations: results
                },
                message: 'NYC DOB Violations synced successfully via NYC Open Data API'
            });
        }
        catch (error) {
            next(error);
        }
    }
    async syncAllNycDobViolations(req, res, next) {
        try {
            let companyId = req.user?.companyId;
            if (!companyId) {
                const firstCompany = await database_1.default.company.findFirst();
                companyId = firstCompany?.id;
            }
            const properties = await database_1.default.property.findMany({
                where: companyId ? { companyId } : {},
            });
            const propertiesWithBin = properties.filter((p) => (p.nycBin && p.nycBin.trim().length > 0) || (p.bin && p.bin.trim().length > 0));
            const { nycDobService } = await Promise.resolve().then(() => __importStar(require('../services/nycDob.service')));
            const syncedPropertiesResults = [];
            let totalSyncedCount = 0;
            for (const prop of propertiesWithBin) {
                const cleanBin = (prop.nycBin || prop.bin || '').trim();
                if (!cleanBin)
                    continue;
                const results = await nycDobService.fetchViolationsByBin(cleanBin);
                if (results.length > 0) {
                    let targetUnit = await database_1.default.unit.findFirst({
                        where: { propertyId: prop.id },
                    });
                    if (!targetUnit) {
                        let building = await database_1.default.building.findFirst({ where: { propertyId: prop.id } });
                        if (!building) {
                            building = await database_1.default.building.create({
                                data: { propertyId: prop.id, name: 'Main Building', floors: 1 },
                            });
                        }
                        targetUnit = await database_1.default.unit.create({
                            data: {
                                propertyId: prop.id,
                                buildingId: building.id,
                                unitNumber: 'Building Wide',
                                floor: 1,
                                bedrooms: 0,
                                bathrooms: 1,
                                squareFootage: 2500,
                                rentAmount: 0,
                                securityDeposit: 0,
                                availabilityDate: new Date(),
                                status: 'Occupied',
                            },
                        });
                    }
                    let syncedForThisProp = 0;
                    for (const item of results.slice(0, 100)) {
                        const existing = await database_1.default.violation.findFirst({
                            where: {
                                companyId,
                                title: item.violationNumber,
                            },
                        });
                        if (!existing) {
                            await database_1.default.violation.create({
                                data: {
                                    companyId,
                                    unitId: targetUnit.id,
                                    title: item.violationNumber,
                                    description: item.description,
                                    fineAmount: item.severity === 'Critical' ? 500 : 250,
                                    status: item.status,
                                },
                            });
                            syncedForThisProp++;
                        }
                        else {
                            // Update compliance status if updated by NYC Dept of Buildings, ensuring unitId is valid
                            await database_1.default.violation.update({
                                where: { id: existing.id },
                                data: {
                                    unitId: targetUnit.id,
                                    status: item.status,
                                    description: item.description,
                                },
                            });
                        }
                    }
                    syncedPropertiesResults.push({
                        propertyId: prop.id,
                        propertyName: prop.name,
                        address: prop.address || prop.streetAddress,
                        bin: cleanBin,
                        fetchedCount: results.length,
                        syncedCount: syncedForThisProp,
                    });
                    totalSyncedCount += results.length;
                }
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    totalSyncedCount,
                    syncedPropertiesCount: syncedPropertiesResults.length,
                    syncedProperties: syncedPropertiesResults,
                },
                message: `Successfully synced violations across ${syncedPropertiesResults.length} properties.`,
            });
        }
        catch (error) {
            next(error);
        }
    }
    async dispatchViolation(req, res, next) {
        try {
            const { violationId } = req.body;
            const companyId = req.user?.companyId;
            if (violationId) {
                // 1. Mark violation status as Disputed/In Progress or keep track
                await database_1.default.violation.updateMany({
                    where: { id: violationId },
                    data: { status: 'Disputed' },
                });
                // 2. Fetch violation details to create a real ServiceRequest in DB
                const violation = await database_1.default.violation.findFirst({
                    where: { id: violationId },
                    include: { unit: { include: { property: true } } },
                });
                if (violation) {
                    let targetPropertyId = violation.unit?.propertyId;
                    let targetPropertyName = violation.unit?.property?.name || 'NYC Building Asset';
                    if (!targetPropertyId) {
                        const firstProp = await database_1.default.property.findFirst({
                            where: companyId ? { companyId } : {},
                        });
                        targetPropertyId = firstProp?.id;
                        targetPropertyName = firstProp?.name || 'NYC Building Asset';
                    }
                    if (targetPropertyId) {
                        // Create ServiceRequest so it lands in Service Requests UI for staff assignment
                        await database_1.default.serviceRequest.create({
                            data: {
                                propertyId: targetPropertyId,
                                propertyName: targetPropertyName,
                                unitNumber: violation.unit?.unitNumber || 'Building Wide',
                                tenantName: 'NYC DOB Compliance Auditor',
                                title: `NYC DOB Violation: ${violation.title}`,
                                description: violation.description || 'DOB Building Compliance Citation',
                                category: 'Building Code Compliance',
                                priority: 'Emergency',
                                status: 'Pending',
                                messages: '[]',
                                companyId: companyId || violation.companyId || undefined,
                            },
                        });
                    }
                }
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                message: 'Violation dispatched and converted to Service Request in DB successfully',
            });
        }
        catch (error) {
            next(error);
        }
    }
    async getTenantMessages(req, res, next) {
        try {
            let messages = await database_1.default.tenantMessage.findMany({
                orderBy: { createdAt: 'desc' },
            });
            if (messages.length === 0) {
                await database_1.default.tenantMessage.createMany({
                    data: [
                        {
                            sender: 'Property Manager Office',
                            recipient: 'Alex Mercer',
                            subject: 'Upcoming HVAC Maintenance Inspection',
                            body: 'Hello Alex, please be advised that HVAC filters will be replaced this Thursday between 9 AM and 12 PM.',
                        },
                        {
                            sender: 'Leasing Office',
                            recipient: 'Alex Mercer',
                            subject: 'Parking Pass Renewal Notice',
                            body: 'Your reserved spot #42 parking pass is set to expire end of month. Reply to confirm auto-renewal.',
                        },
                    ],
                });
                messages = await database_1.default.tenantMessage.findMany({
                    orderBy: { createdAt: 'desc' },
                });
            }
            const threads = [
                {
                    id: 'thread-1',
                    senderName: 'Property Manager Office',
                    role: 'Management',
                    unread: false,
                    messages: messages
                        .filter((m) => m.sender === 'Property Manager Office' || m.recipient === 'Property Manager Office')
                        .map((m) => ({
                        id: m.id,
                        senderName: m.sender,
                        role: m.sender.includes('Resident') ? 'Tenant' : 'Management',
                        timestamp: new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                        date: new Date(m.createdAt).toISOString().split('T')[0],
                        subject: m.subject,
                        body: m.body,
                    })),
                },
                {
                    id: 'thread-2',
                    senderName: 'Leasing Office',
                    role: 'Leasing Desk',
                    unread: true,
                    messages: messages
                        .filter((m) => m.sender === 'Leasing Office' || m.recipient === 'Leasing Office')
                        .map((m) => ({
                        id: m.id,
                        senderName: m.sender,
                        role: m.sender.includes('Resident') ? 'Tenant' : 'Leasing Desk',
                        timestamp: new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                        date: new Date(m.createdAt).toISOString().split('T')[0],
                        subject: m.subject,
                        body: m.body,
                    })),
                },
            ];
            return (0, apiResponse_1.sendSuccess)({ res, data: threads });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Invoices ---
    async getInvoices(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            let whereClause = companyId ? { companyId } : {};
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(companyId);
            if ((req.user?.role === 'Tenant' || req.user?.roleName === 'Tenant') && req.user?.email) {
                const tenant = await database_1.default.tenant.findFirst({
                    where: { email: req.user.email, ...(companyId ? { companyId } : {}) },
                });
                if (!tenant || String(tenant.status || '') === 'Inactive' || softDeleted.tenants.has(tenant.id)) {
                    return (0, apiResponse_1.sendSuccess)({ res, data: [] });
                }
                whereClause = { tenantId: tenant.id, ...(companyId ? { companyId } : {}) };
            }
            else if (companyId) {
                whereClause = {
                    companyId,
                    tenant: {
                        companyId,
                        status: { not: 'Inactive' },
                    },
                };
            }
            const rawInvoices = await database_1.default.invoice.findMany({
                where: whereClause,
                include: { tenant: true },
                orderBy: { dueDate: 'asc' },
            }).catch(async (err) => {
                console.warn('Portal invoices findMany with tenant include failed, falling back:', err.message);
                return database_1.default.invoice.findMany({
                    where: whereClause,
                    orderBy: { dueDate: 'asc' },
                });
            });
            const invoices = rawInvoices.filter((inv) => !softDeleted.invoices.has(inv.id) &&
                !(inv.tenantId && softDeleted.tenants.has(inv.tenantId)) &&
                !(inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId))) &&
                !(0, restoreBinFilter_1.isDeletedUnitRecord)(softDeleted, inv.propertyId, inv.unitNumber));
            return (0, apiResponse_1.sendSuccess)({ res, data: invoices });
        }
        catch (error) {
            next(error);
        }
    }
    async createTenantMessage(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            const tenantFullName = tenant ? `${tenant.firstName} ${tenant.lastName} (Resident)` : 'Resident';
            const { sender, recipient, subject, body } = req.body;
            const newMsg = await database_1.default.tenantMessage.create({
                data: {
                    sender: sender || tenantFullName,
                    recipient: recipient || 'Property Manager Office',
                    subject: subject || 'General Inquiry',
                    body: body || '',
                },
            });
            return (0, apiResponse_1.sendSuccess)({
                res,
                statusCode: 201,
                data: {
                    id: newMsg.id,
                    senderName: newMsg.sender,
                    role: 'Tenant',
                    timestamp: new Date(newMsg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                    date: new Date(newMsg.createdAt).toISOString().split('T')[0],
                    subject: newMsg.subject,
                    body: newMsg.body,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    async createInvoice(req, res, next) {
        try {
            const { tenantId, amount, dueDate, status } = req.body;
            const tenant = await database_1.default.tenant.findUnique({
                where: { id: tenantId },
                include: { leases: { include: { property: true } } }
            });
            const tenantName = tenant ? `${tenant.firstName} ${tenant.lastName}` : 'Unknown Tenant';
            const lease = tenant?.leases?.[0];
            const propertyId = lease?.propertyId || 'default-property';
            const propertyName = lease?.property?.name || 'Unknown Property';
            const parsedAmount = parseFloat(amount || '0');
            const isPaid = status === 'Paid';
            const invoice = await database_1.default.invoice.create({
                data: {
                    tenantId,
                    tenantName,
                    propertyId,
                    propertyName,
                    amount: parsedAmount,
                    balance: isPaid ? 0 : (req.body.balance !== undefined ? parseFloat(req.body.balance) : parsedAmount),
                    paidAmount: isPaid ? parsedAmount : (req.body.paidAmount !== undefined ? parseFloat(req.body.paidAmount) : 0),
                    dueDate: String(dueDate || (0, billingAutomation_service_1.getNewYorkDateStr)()),
                    status: status || (isPaid ? 'Paid' : 'Sent'),
                    lineItems: JSON.stringify(req.body.lineItems || []),
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: invoice });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteInvoice(req, res, next) {
        try {
            await database_1.default.invoice.delete({
                where: { id: req.params.id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Charges ---
    async getCharges(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            let whereClause = companyId ? { companyId } : {};
            if ((req.user?.role === 'Tenant' || req.user?.roleName === 'Tenant') && req.user?.email) {
                const tenant = await database_1.default.tenant.findFirst({
                    where: { email: req.user.email, ...(companyId ? { companyId } : {}) },
                });
                if (tenant) {
                    whereClause = { tenantId: tenant.id, ...(companyId ? { companyId } : {}) };
                }
                else {
                    return (0, apiResponse_1.sendSuccess)({ res, data: [] });
                }
            }
            else if (companyId) {
                whereClause = {
                    companyId,
                    tenant: {
                        companyId,
                        status: { not: 'Inactive' },
                    },
                };
            }
            const charges = await database_1.default.charge.findMany({
                where: whereClause,
                include: { tenant: true },
                orderBy: { createdAt: 'desc' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: charges });
        }
        catch (error) {
            next(error);
        }
    }
    async createCharge(req, res, next) {
        try {
            const { tenantId, title, amount, status } = req.body;
            const charge = await database_1.default.charge.create({
                data: {
                    tenantId,
                    title,
                    amount: parseFloat(amount || '0'),
                    status: status || 'Active',
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: charge });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteCharge(req, res, next) {
        try {
            await database_1.default.charge.delete({
                where: { id: req.params.id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Deposits ---
    async getDeposits(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            let whereClause = companyId ? { companyId } : {};
            if ((req.user?.role === 'Tenant' || req.user?.roleName === 'Tenant') && req.user?.email) {
                const tenant = await database_1.default.tenant.findFirst({
                    where: { email: req.user.email, ...(companyId ? { companyId } : {}) },
                });
                if (tenant) {
                    whereClause = { tenantId: tenant.id, ...(companyId ? { companyId } : {}) };
                }
                else {
                    return (0, apiResponse_1.sendSuccess)({ res, data: [] });
                }
            }
            else if (companyId) {
                whereClause = {
                    companyId,
                    tenant: {
                        companyId,
                        status: { not: 'Inactive' },
                    },
                };
            }
            const deposits = await database_1.default.deposit.findMany({
                where: whereClause,
                include: { tenant: true },
                orderBy: { createdAt: 'desc' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: deposits });
        }
        catch (error) {
            next(error);
        }
    }
    async getTenantNotifications(req, res, next) {
        try {
            const tenantEmail = req.user?.email;
            let tenantId;
            let companyId = req.user?.companyId;
            if (tenantEmail) {
                const tenant = await database_1.default.tenant.findFirst({ where: { email: tenantEmail } });
                if (tenant) {
                    tenantId = tenant.id;
                    companyId = companyId || tenant.companyId || undefined;
                }
            }
            const tenantTargetIds = [tenantId, req.user?.userId || req.user?.id].filter(Boolean);
            // Fetch from notification table where role = 'Tenant'
            const roleNotifs = await database_1.default.notification.findMany({
                where: {
                    role: 'Tenant',
                    ...(companyId ? { companyId } : {}),
                    ...(tenantTargetIds.length > 0
                        ? {
                            OR: [
                                { targetId: { in: tenantTargetIds } },
                                { userId: { in: tenantTargetIds } },
                            ],
                        }
                        : {}),
                },
                orderBy: { createdAt: 'desc' },
            });
            const formatted = roleNotifs.map((n) => ({
                id: n.id,
                title: n.title,
                message: n.message,
                type: n.type || 'info',
                role: 'Tenant',
                read: n.read,
                createdAt: n.createdAt,
                timestamp: new Date(n.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                date: new Date(n.createdAt).toISOString().split('T')[0],
            }));
            return (0, apiResponse_1.sendSuccess)({ res, data: formatted });
        }
        catch (error) {
            next(error);
        }
    }
    async markTenantNotificationRead(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const id = req.params.id;
            if (id === 'all') {
                const tenantEmail = req.user?.email;
                let tenantId;
                if (tenantEmail) {
                    const tenant = await database_1.default.tenant.findFirst({ where: { email: tenantEmail } });
                    if (tenant)
                        tenantId = tenant.id;
                }
                const targetIds = [tenantId, req.user?.userId || req.user?.id].filter(Boolean);
                await database_1.default.notification.updateMany({
                    where: {
                        role: 'Tenant',
                        ...(companyId ? { companyId } : {}),
                        ...(targetIds.length > 0
                            ? {
                                OR: [
                                    { targetId: { in: targetIds } },
                                    { userId: { in: targetIds } },
                                ],
                            }
                            : {}),
                    },
                    data: { read: true },
                });
            }
            else {
                await database_1.default.notification.updateMany({
                    where: { id },
                    data: { read: true },
                });
            }
            return (0, apiResponse_1.sendSuccess)({ res, message: 'Notification mark as read' });
        }
        catch (error) {
            next(error);
        }
    }
    async clearTenantNotifications(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const tenantEmail = req.user?.email;
            let tenantId;
            if (tenantEmail) {
                const tenant = await database_1.default.tenant.findFirst({ where: { email: tenantEmail } });
                if (tenant)
                    tenantId = tenant.id;
            }
            const targetIds = [tenantId, req.user?.userId || req.user?.id].filter(Boolean);
            await database_1.default.notification.deleteMany({
                where: {
                    role: 'Tenant',
                    ...(companyId ? { companyId } : {}),
                    ...(targetIds.length > 0
                        ? {
                            OR: [
                                { targetId: { in: targetIds } },
                                { userId: { in: targetIds } },
                            ],
                        }
                        : {}),
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, message: 'All notifications cleared' });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteTenantNotification(req, res, next) {
        try {
            const id = String(req.params.id);
            await database_1.default.notification.deleteMany({
                where: { id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, message: 'Notification deleted' });
        }
        catch (error) {
            next(error);
        }
    }
    async getStaffProfile(req, res, next) {
        try {
            let staff = await database_1.default.staffProfile.findFirst();
            if (!staff) {
                staff = await database_1.default.staffProfile.create({
                    data: {
                        name: 'Marcus Vance',
                        specialist: 'Senior Maintenance Lead',
                        email: 'marcus.vance@apexpm.com',
                        phone: '(512) 555-0199',
                        role: 'Maintenance Staff',
                        assignedProperties: 'Sunset Villas, Apex Heights, Lakeside',
                        joinedDate: 'January 15th, 2025',
                        isAvailable: true,
                        completedJobs: 142,
                        avgResponseTime: '38 Min',
                        customerRating: '4.92 / 5.0',
                    },
                });
            }
            return (0, apiResponse_1.sendSuccess)({ res, data: staff });
        }
        catch (error) {
            next(error);
        }
    }
    async updateStaffProfile(req, res, next) {
        try {
            const { isAvailable, name, email, phone } = req.body;
            let staff = await database_1.default.staffProfile.findFirst();
            if (!staff) {
                staff = await database_1.default.staffProfile.create({
                    data: {
                        name: name || 'Marcus Vance',
                        specialist: 'Senior Maintenance Lead',
                        email: email || 'marcus.vance@apexpm.com',
                        phone: phone || '(512) 555-0199',
                        isAvailable: typeof isAvailable === 'boolean' ? isAvailable : true,
                    },
                });
            }
            else {
                staff = await database_1.default.staffProfile.update({
                    where: { id: staff.id },
                    data: {
                        ...(typeof isAvailable === 'boolean' && { isAvailable }),
                        ...(name && { name }),
                        ...(email && { email }),
                        ...(phone && { phone }),
                    },
                });
            }
            return (0, apiResponse_1.sendSuccess)({ res, data: staff });
        }
        catch (error) {
            next(error);
        }
    }
    async getStaffTasks(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const userEmail = req.user?.email;
            let vendor = null;
            if (userEmail) {
                vendor = await database_1.default.vendor.findFirst({ where: { email: userEmail } });
            }
            // Build query filter for ServiceRequests
            const srWhere = {};
            if (companyId) {
                srWhere.companyId = companyId;
            }
            if (vendor) {
                srWhere.OR = [
                    { assignedVendorId: vendor.id },
                    { assignedVendorName: vendor.contactName || vendor.companyName },
                    { assignedTechnician: vendor.contactName }
                ];
                if (companyId) {
                    srWhere.companyId = companyId;
                }
            }
            // Build query filter for WorkOrders
            const woWhere = {};
            if (companyId) {
                woWhere.companyId = companyId;
            }
            if (vendor) {
                woWhere.vendorId = vendor.id;
            }
            // 1. Fetch ServiceRequests
            const serviceRequests = await database_1.default.serviceRequest.findMany({
                where: Object.keys(srWhere).length > 0 ? srWhere : (companyId ? { companyId } : {}),
                orderBy: { createdAt: 'desc' },
            });
            // 2. Fetch WorkOrders
            const workOrders = await database_1.default.workOrder.findMany({
                where: Object.keys(woWhere).length > 0 ? woWhere : (companyId ? { companyId } : {}),
                include: { property: true, vendor: true },
                orderBy: { createdAt: 'desc' },
            });
            // Fetch company tenants to provide complete Resident Contact Details
            const companyTenants = await database_1.default.tenant.findMany({
                where: companyId ? { companyId } : {},
                select: { id: true, firstName: true, lastName: true, email: true, phone: true }
            });
            const tenantById = new Map(companyTenants.map((t) => [t.id, t]));
            const tenantByName = new Map(companyTenants.map((t) => [`${t.firstName} ${t.lastName}`.toLowerCase().trim(), t]));
            const formattedServiceRequests = serviceRequests.map((sr) => {
                const tenant = sr.tenantId ? tenantById.get(sr.tenantId) : (sr.tenantName ? tenantByName.get(sr.tenantName.toLowerCase().trim()) : null);
                const residentName = tenant ? `${tenant.firstName} ${tenant.lastName}`.trim() : (sr.tenantName || 'Current Resident');
                const residentPhone = tenant?.phone || null;
                const residentEmail = tenant?.email || null;
                return {
                    id: sr.id,
                    workOrderNumber: `SR-${sr.id.slice(0, 8).toUpperCase()}`,
                    propertyName: sr.propertyName || 'Property',
                    unitNumber: sr.unitNumber ? (sr.unitNumber.toLowerCase().includes('unit') ? sr.unitNumber : `Unit ${sr.unitNumber}`) : '',
                    issue: sr.title,
                    category: sr.category || (sr.title.toLowerCase().includes('hvac') ? 'HVAC' : sr.title.toLowerCase().includes('plumbing') ? 'Plumbing' : 'General'),
                    priority: sr.priority === 'Normal' ? 'Medium' : sr.priority || 'Medium',
                    status: sr.status === 'Open' || sr.status === 'New' || sr.status === 'Submitted' ? 'New' : sr.status === 'InProgress' || sr.status === 'In Progress' ? 'In Progress' : sr.status === 'Completed' ? 'Completed' : sr.status === 'Closed' ? 'Closed' : sr.status === 'Rejected' ? 'Rejected' : sr.status === 'Assigned' ? 'Assigned' : sr.status || 'New',
                    assignedTechnician: sr.assignedVendorName || sr.assignedTechnician || (vendor ? (vendor.contactName || vendor.companyName) : 'Maintenance Staff'),
                    dueDate: sr.scheduledDate || (sr.createdAt ? new Date(sr.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0]),
                    scheduledDate: sr.scheduledDate || null,
                    preferredTime: sr.scheduledDate || (sr.notes?.includes('Preferred Visit:') ? sr.notes.replace('Preferred Visit:', '').trim() : null) || (sr.description?.match(/\[Preferred Visit:\s*([^\]]+)\]/)?.[1]) || null,
                    createdAt: sr.createdAt ? new Date(sr.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                    description: sr.description || '',
                    tenantId: sr.tenantId || tenant?.id || null,
                    tenantName: residentName,
                    tenantPhone: residentPhone,
                    tenantEmail: residentEmail,
                    permissionToEnter: true,
                    estimatedCost: sr.estimatedCost || 0,
                    actualCost: sr.labourCost || sr.cost || 0,
                    labourCost: sr.labourCost || 0,
                    materialsCost: sr.materialsCost || 0,
                    extraExpenses: sr.extraExpenses || 0,
                    rejectReason: sr.status === 'Rejected' ? sr.notes : null,
                    resolutionNotes: sr.status === 'Completed' ? sr.notes : null,
                };
            });
            const formattedWorkOrders = workOrders.map((wo, index) => ({
                id: wo.id,
                workOrderNumber: `WO-${1001 + index}`,
                propertyName: wo.property?.name || 'Property',
                unitNumber: 'Unit 101',
                issue: wo.title,
                category: wo.title.toLowerCase().includes('hvac') ? 'HVAC' : wo.title.toLowerCase().includes('plumbing') ? 'Plumbing' : 'General',
                priority: wo.priority === 'Normal' ? 'Medium' : wo.priority || 'Medium',
                status: wo.status === 'Open' || wo.status === 'Submitted' ? 'New' : (wo.status === 'InProgress' || wo.status === 'In Progress' || wo.status === 'In_Progress') ? 'In Progress' : wo.status === 'Completed' ? 'Completed' : wo.status === 'Closed' ? 'Closed' : wo.status === 'Rejected' ? 'Rejected' : wo.status === 'Assigned' ? 'Assigned' : wo.status || 'New',
                assignedTechnician: wo.vendor?.contactName || wo.vendor?.companyName || 'Maintenance Staff',
                dueDate: wo.createdAt ? new Date(wo.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                createdAt: wo.createdAt ? new Date(wo.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
                description: wo.description || '',
                permissionToEnter: true,
                estimatedCost: wo.estimatedCost || 0,
                actualCost: wo.actualCost || 0,
                labourCost: wo.labourCost || 0,
                materialsCost: wo.materialsCost || 0,
                extraExpenses: wo.extraExpenses || 0,
                rejectReason: wo.rejectReason || null,
                resolutionNotes: wo.resolutionNotes || null,
            }));
            const combined = [...formattedServiceRequests, ...formattedWorkOrders];
            return (0, apiResponse_1.sendSuccess)({ res, data: combined });
        }
        catch (error) {
            next(error);
        }
    }
    async updateStaffTaskStatus(req, res, next) {
        try {
            const id = req.params.id;
            const { status, actualCost, rejectReason, resolutionNotes, labourCost, materialsCost, extraExpenses } = req.body;
            const statusMap = {
                'Open': 'Open',
                'New': 'Submitted',
                'Submitted': 'Submitted',
                'Approved': 'Approved',
                'Assigned': 'Assigned',
                'Accepted': 'Accepted',
                'InProgress': 'InProgress',
                'In Progress': 'InProgress',
                'In_Progress': 'InProgress',
                'Completed': 'Completed',
                'Rejected': 'Rejected',
                'Cancelled': 'Cancelled',
                'Closed': 'Closed',
                'Returned': 'Returned',
            };
            const mappedStatus = status ? (statusMap[status] ?? status) : undefined;
            const finalLabour = labourCost !== undefined && labourCost !== null ? parseFloat(String(labourCost)) : 0;
            const finalMaterials = materialsCost !== undefined && materialsCost !== null ? parseFloat(String(materialsCost)) : 0;
            const finalExtra = extraExpenses !== undefined && extraExpenses !== null ? parseFloat(String(extraExpenses)) : 0;
            const computedCost = (labourCost !== undefined || materialsCost !== undefined || extraExpenses !== undefined)
                ? (finalLabour + finalMaterials + finalExtra)
                : (actualCost !== undefined && actualCost !== null ? parseFloat(String(actualCost)) : undefined);
            // First check ServiceRequest table
            const existingSr = await database_1.default.serviceRequest.findUnique({ where: { id } });
            if (existingSr) {
                const srStatus = mappedStatus === 'InProgress' ? 'In Progress' : mappedStatus;
                const updatedSr = await database_1.default.serviceRequest.update({
                    where: { id },
                    data: {
                        ...(srStatus && { status: srStatus }),
                        ...(labourCost !== undefined ? { cost: parseFloat(String(labourCost)) } : (actualCost !== undefined && { cost: parseFloat(String(actualCost)) })),
                        ...(labourCost !== undefined && labourCost !== null && { labourCost: parseFloat(String(labourCost)) }),
                        ...(extraExpenses !== undefined && extraExpenses !== null && { extraExpenses: parseFloat(String(extraExpenses)) }),
                        ...(rejectReason && { notes: rejectReason }),
                        ...(resolutionNotes && { notes: resolutionNotes }),
                    },
                });
                return (0, apiResponse_1.sendSuccess)({ res, data: updatedSr });
            }
            // Check WorkOrder table
            const existingWo = await database_1.default.workOrder.findUnique({ where: { id } });
            if (existingWo) {
                const order = await database_1.default.workOrder.update({
                    where: { id },
                    data: {
                        ...(mappedStatus && { status: mappedStatus }),
                        ...(labourCost !== undefined ? { actualCost: parseFloat(String(labourCost)) } : (actualCost !== undefined && { actualCost: parseFloat(String(actualCost)) })),
                        ...(labourCost !== undefined && labourCost !== null && { labourCost: parseFloat(String(labourCost)) }),
                        ...(materialsCost !== undefined && materialsCost !== null && { materialsCost: parseFloat(String(materialsCost)) }),
                        ...(extraExpenses !== undefined && extraExpenses !== null && { extraExpenses: parseFloat(String(extraExpenses)) }),
                        ...(rejectReason && { rejectReason }),
                        ...(resolutionNotes && { resolutionNotes }),
                        ...(mappedStatus === 'Completed' && { completedAt: new Date() }),
                    },
                });
                return (0, apiResponse_1.sendSuccess)({ res, data: order });
            }
            return res.status(404).json({ success: false, error: { message: 'Task not found' } });
        }
        catch (error) {
            next(error);
        }
    }
    async createDeposit(req, res, next) {
        try {
            const { tenantId, amount, status } = req.body;
            const deposit = await database_1.default.deposit.create({
                data: {
                    tenantId,
                    amount: parseFloat(amount || '0'),
                    status: status || 'Held',
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: deposit });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteDeposit(req, res, next) {
        try {
            await database_1.default.deposit.delete({
                where: { id: req.params.id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Expenses ---
    async getExpenses(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const activeProps = await database_1.default.property.findMany({
                where: {
                    ...(companyId ? { companyId } : {}),
                    status: { notIn: ['Inactive', 'Deleted'] },
                },
                select: { id: true },
            });
            const activePropertyIds = new Set(activeProps.map((p) => p.id));
            const expenses = await database_1.default.expense.findMany({
                orderBy: { date: 'desc' },
            });
            const filtered = expenses.filter((e) => {
                let parsed = {};
                try {
                    parsed = JSON.parse(e.description || '{}');
                }
                catch { }
                if (parsed.companyId && companyId && parsed.companyId !== companyId) {
                    return false;
                }
                if (parsed.propertyId) {
                    return activePropertyIds.has(parsed.propertyId);
                }
                return Boolean(parsed.companyId && parsed.companyId === companyId);
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: filtered });
        }
        catch (error) {
            next(error);
        }
    }
    async createExpense(req, res, next) {
        try {
            const { category, amount, date, description } = req.body;
            const parsedAmount = parseFloat(amount || '0');
            const companyId = req.user?.companyId;
            let parsedDesc = {};
            try {
                parsedDesc = JSON.parse(description || '{}');
            }
            catch (e) {
                parsedDesc = {};
            }
            if (companyId && !parsedDesc.companyId) {
                parsedDesc.companyId = companyId;
            }
            const payeeType = parsedDesc.payeeType || req.body.payeeType || 'Vendor';
            const payeeId = parsedDesc.payeeId || req.body.payeeId || '';
            const propertyId = parsedDesc.propertyId || req.body.propertyId || null;
            const propertyName = parsedDesc.propertyName || req.body.propertyName || 'Property';
            const unitId = parsedDesc.unitId || req.body.unitId || null;
            const expense = await database_1.default.$transaction(async (tx) => {
                const exp = await tx.expense.create({
                    data: {
                        category,
                        amount: parsedAmount,
                        date: new Date(date || Date.now()),
                        description: JSON.stringify(parsedDesc),
                    },
                });
                // 1. Debit (Increase) Expense account: e.g. "5010" or first Account of type "Expense"
                const expenseAccount = await tx.coAAccount.findFirst({
                    where: companyId
                        ? { companyId, OR: [{ accountCode: '5010' }, { type: 'Expense' }] }
                        : { OR: [{ accountCode: '5010' }, { type: 'Expense' }] }
                });
                if (expenseAccount) {
                    await tx.coAAccount.update({
                        where: { id: expenseAccount.id },
                        data: { balance: { increment: parsedAmount } }
                    });
                }
                // 2. Credit (Decrease) Checking Account: e.g. "1010" or first Account of type "Asset"
                const checkingAccount = await tx.coAAccount.findFirst({
                    where: companyId
                        ? { companyId, OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
                        : { OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
                });
                if (checkingAccount) {
                    await tx.coAAccount.update({
                        where: { id: checkingAccount.id },
                        data: { balance: { decrement: parsedAmount } }
                    });
                }
                // 3. Multi-Tenant SaaS Auto-Sync:
                // If Payee Type is 'Owner' (Property Owner Distribution)
                if (payeeType === 'Owner' || payeeType === 'Property Owner (Distribution)' || category?.toLowerCase().includes('distribution')) {
                    let ownerIdToUse = payeeId;
                    if (!ownerIdToUse && propertyId) {
                        const prop = await tx.property.findUnique({ where: { id: propertyId } });
                        if (prop && prop.ownerId) {
                            ownerIdToUse = prop.ownerId;
                        }
                    }
                    if (!ownerIdToUse) {
                        const firstOwner = await tx.owner.findFirst({
                            where: companyId ? { companyId } : {},
                        });
                        if (firstOwner)
                            ownerIdToUse = firstOwner.id;
                    }
                    if (ownerIdToUse) {
                        await tx.ownerDistribution.create({
                            data: {
                                ownerId: ownerIdToUse,
                                amount: parsedAmount,
                                status: 'Completed',
                                processedDate: new Date(date || Date.now()),
                                period: propertyName ? `${propertyName} Distribution` : 'Property Distribution',
                            },
                        });
                    }
                }
                // Expenses are strictly operating expenditures and do NOT pollute tenant rent payment records
                return exp;
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: expense });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteExpense(req, res, next) {
        try {
            await database_1.default.expense.delete({
                where: { id: req.params.id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Maintenance Requests ---
    async getMaintenanceRequests(req, res, next) {
        try {
            const reqs = await database_1.default.maintenanceRequest.findMany({
                orderBy: { createdAt: 'desc' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: reqs });
        }
        catch (error) {
            next(error);
        }
    }
    async createMaintenanceRequest(req, res, next) {
        try {
            const { title, description, propertyName, unitNumber, priority, status } = req.body;
            const request = await database_1.default.maintenanceRequest.create({
                data: {
                    title,
                    description,
                    propertyName,
                    unitNumber,
                    priority: priority || 'Normal',
                    status: status || 'New',
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: request });
        }
        catch (error) {
            next(error);
        }
    }
    async updateMaintenanceRequest(req, res, next) {
        try {
            const { status, priority, title, description } = req.body;
            const request = await database_1.default.maintenanceRequest.update({
                where: { id: req.params.id },
                data: { status, priority, title, description },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: request });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteMaintenanceRequest(req, res, next) {
        try {
            await database_1.default.maintenanceRequest.delete({
                where: { id: req.params.id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Inspections ---
    async getInspections(req, res, next) {
        try {
            const inspections = await database_1.default.inspection.findMany({
                orderBy: { startedAt: 'asc' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: inspections });
        }
        catch (error) {
            next(error);
        }
    }
    async createInspection(req, res, next) {
        try {
            const { status, date } = req.body;
            const timestampSuffix = String(Date.now()).slice(-6);
            const randomSuffix = String(Math.floor(100 + Math.random() * 900));
            const inspectionNumber = `MI-${timestampSuffix}${randomSuffix}`;
            const inspection = await database_1.default.inspection.create({
                data: {
                    inspectionNumber,
                    status: status || 'DRAFT',
                    startedAt: date ? new Date(date) : new Date(),
                    templateName: 'Standard Template',
                    templateVersion: 1,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: inspection });
        }
        catch (error) {
            next(error);
        }
    }
    async updateInspection(req, res, next) {
        try {
            const { status, date } = req.body;
            const inspection = await database_1.default.inspection.update({
                where: { id: req.params.id },
                data: {
                    status: status,
                    startedAt: date ? new Date(date) : undefined,
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: inspection });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteInspection(req, res, next) {
        try {
            await database_1.default.inspection.delete({
                where: { id: req.params.id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Income ---
    async getIncome(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const activeProps = await database_1.default.property.findMany({
                where: {
                    ...(companyId ? { companyId } : {}),
                    status: { notIn: ['Inactive', 'Deleted'] },
                },
                select: { id: true },
            });
            const activePropertyIds = new Set(activeProps.map((p) => p.id));
            const incomes = await database_1.default.income.findMany({
                orderBy: { date: 'desc' },
            });
            const filtered = incomes.filter((i) => {
                let parsed = {};
                try {
                    parsed = JSON.parse(i.description || '{}');
                }
                catch { }
                if (parsed.companyId && companyId && parsed.companyId !== companyId) {
                    return false;
                }
                if (parsed.propertyId) {
                    return activePropertyIds.has(parsed.propertyId);
                }
                return Boolean(parsed.companyId && parsed.companyId === companyId);
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: filtered });
        }
        catch (error) {
            next(error);
        }
    }
    async createIncome(req, res, next) {
        try {
            const { category, amount, date, description, status } = req.body;
            const companyId = req.user?.companyId;
            let descObj = {};
            try {
                descObj = JSON.parse(description || '{}');
            }
            catch {
                descObj = { text: description };
            }
            if (companyId && !descObj.companyId) {
                descObj.companyId = companyId;
            }
            const income = await database_1.default.income.create({
                data: {
                    category,
                    amount: parseFloat(amount || '0'),
                    date: new Date(date || Date.now()),
                    description: JSON.stringify(descObj),
                    status: status || 'Cleared',
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: income });
        }
        catch (error) {
            next(error);
        }
    }
    async deleteIncome(req, res, next) {
        try {
            await database_1.default.income.delete({
                where: { id: req.params.id },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: { success: true } });
        }
        catch (error) {
            next(error);
        }
    }
    // --- Signatures ---
    async getSignatures(req, res, next) {
        try {
            const signatures = await database_1.default.signature.findMany({
                orderBy: { createdAt: 'desc' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: signatures });
        }
        catch (error) {
            next(error);
        }
    }
    async createSignature(req, res, next) {
        try {
            const { documentName, documentId, recipientName, recipientEmail, expiresAt } = req.body;
            const signature = await database_1.default.signature.create({
                data: {
                    documentName,
                    documentId,
                    recipientName,
                    recipientEmail,
                    status: 'Sent',
                    expiresAt: expiresAt ? new Date(expiresAt) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: signature });
        }
        catch (error) {
            next(error);
        }
    }
    async cancelSignature(req, res, next) {
        try {
            const signature = await database_1.default.signature.update({
                where: { id: req.params.id },
                data: { status: 'Cancelled' },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: signature });
        }
        catch (error) {
            next(error);
        }
    }
    async updateScreeningReport(req, res, next) {
        try {
            const id = req.params.id;
            const { status, dob, ssn, authorized } = req.body;
            const updateData = {};
            if (status !== undefined)
                updateData.status = status;
            if (dob !== undefined)
                updateData.dob = dob;
            if (ssn !== undefined)
                updateData.ssn = ssn;
            if (authorized !== undefined)
                updateData.authorized = authorized;
            if (status === 'Completed') {
                updateData.creditScore = 720;
                updateData.criminalPass = true;
                updateData.evictionPass = true;
            }
            const report = await database_1.default.screeningReport.update({
                where: { id },
                data: updateData,
                include: { tenant: true },
            });
            if ((status === 'Approved' || status === 'Completed') && report.tenantId) {
                await database_1.default.tenant.update({
                    where: { id: report.tenantId },
                    data: { status: 'Active' },
                });
                if (report.tenant?.email) {
                    const app = await database_1.default.application.findFirst({
                        where: { email: report.tenant.email },
                    });
                    if (app) {
                        await database_1.default.application.update({
                            where: { id: app.id },
                            data: { status: 'Approved' },
                        });
                    }
                }
            }
            else if (status === 'Declined' && report.tenantId) {
                await database_1.default.tenant.update({
                    where: { id: report.tenantId },
                    data: { status: 'Inactive' },
                });
                if (report.tenant?.email) {
                    const app = await database_1.default.application.findFirst({
                        where: { email: report.tenant.email },
                    });
                    if (app) {
                        await database_1.default.application.update({
                            where: { id: app.id },
                            data: { status: 'Rejected' },
                        });
                    }
                }
            }
            return (0, apiResponse_1.sendSuccess)({ res, data: report });
        }
        catch (error) {
            next(error);
        }
    }
    async uploadScreeningDocument(req, res, next) {
        try {
            const id = req.params.id;
            const file = req.file;
            if (!file) {
                return res.status(400).json({
                    success: false,
                    error: {
                        code: 'BAD_REQUEST',
                        message: 'No document file uploaded.'
                    }
                });
            }
            // Upload file to Cloudinary if setup, else fall back to base64 string
            let documentUrl = '';
            try {
                const result = await new Promise((resolve, reject) => {
                    const uploadStream = cloudinary_1.default.uploader.upload_stream({ folder: 'tenant-screening' }, (error, result) => {
                        if (error)
                            return reject(error);
                        resolve(result);
                    });
                    uploadStream.end(file.buffer);
                });
                documentUrl = result?.secure_url || '';
            }
            catch (err) {
                console.warn('Cloudinary upload failed, falling back to base64 data URI:', err);
                const base64Data = file.buffer ? file.buffer.toString('base64') : '';
                documentUrl = `data:${file.mimetype || 'application/pdf'};base64,${base64Data}`;
            }
            const report = await database_1.default.screeningReport.update({
                where: { id },
                data: {
                    documentUrl,
                    documentName: file?.originalname || 'screening_document',
                    status: 'Pending Approval',
                },
            });
            return (0, apiResponse_1.sendSuccess)({ res, data: report, message: 'Document uploaded successfully.' });
        }
        catch (error) {
            next(error);
        }
    }
    async getUserProfile(req, res, next) {
        try {
            const userId = req.user?.userId;
            const userEmail = req.user?.email;
            let user = null;
            if (userId) {
                user = await database_1.default.user.findUnique({
                    where: { id: userId },
                    include: { role: true, company: true },
                }).catch(() => null);
            }
            if (!user && userEmail) {
                user = await database_1.default.user.findFirst({
                    where: { email: userEmail },
                    include: { role: true, company: true },
                }).catch(() => null);
            }
            if (!user) {
                user = await database_1.default.user.findFirst({
                    include: { role: true, company: true },
                }).catch(() => null);
            }
            if (user) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        id: user.id,
                        firstName: user.firstName,
                        lastName: user.lastName,
                        name: `${user.firstName} ${user.lastName}`.trim(),
                        email: user.email,
                        phone: user.phone || '',
                        role: user.role?.name || req.user?.roleName || 'Collection Manager',
                        department: user.department || 'Collections',
                        company: user.company?.name || '',
                    },
                });
            }
            const authUser = req.user;
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: userId || 'usr-default',
                    firstName: authUser?.firstName || '',
                    lastName: authUser?.lastName || '',
                    name: authUser?.name || `${authUser?.firstName || ''} ${authUser?.lastName || ''}`.trim() || '',
                    email: userEmail || authUser?.email || '',
                    phone: authUser?.phone || '',
                    role: authUser?.roleName || 'Collection Manager',
                    department: 'Collections',
                    company: authUser?.companyName || '',
                },
            });
        }
        catch (error) {
            console.error('getUserProfile error:', error);
            const authUser = req?.user;
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: 'usr-default',
                    firstName: authUser?.firstName || '',
                    lastName: authUser?.lastName || '',
                    name: authUser?.name || '',
                    email: authUser?.email || '',
                    phone: authUser?.phone || '',
                    role: authUser?.roleName || 'Collection Manager',
                    department: 'Collections',
                    company: authUser?.companyName || '',
                },
            });
        }
    }
    async updateUserProfile(req, res, next) {
        try {
            const { name, firstName, lastName, email, phone, department, company } = req.body || {};
            const userId = req.user?.userId;
            const userEmail = req.user?.email || email;
            let targetUser = null;
            if (userId) {
                targetUser = await database_1.default.user.findUnique({
                    where: { id: userId },
                }).catch(() => null);
            }
            if (!targetUser && userEmail) {
                targetUser = await database_1.default.user.findFirst({
                    where: { email: userEmail },
                }).catch(() => null);
            }
            let updatedFirstName = firstName;
            let updatedLastName = lastName;
            if (name && (!firstName || !lastName)) {
                const parts = name.trim().split(' ');
                updatedFirstName = parts[0] || 'User';
                updatedLastName = parts.slice(1).join(' ') || '';
            }
            if (targetUser) {
                const updated = await database_1.default.user.update({
                    where: { id: targetUser.id },
                    data: {
                        firstName: updatedFirstName || targetUser.firstName,
                        lastName: updatedLastName !== undefined ? updatedLastName : targetUser.lastName,
                        email: email || targetUser.email,
                        phone: phone || targetUser.phone,
                    },
                    include: { role: true, company: true },
                }).catch(() => null);
                if (updated) {
                    return (0, apiResponse_1.sendSuccess)({
                        res,
                        data: {
                            id: updated.id,
                            firstName: updated.firstName,
                            lastName: updated.lastName,
                            name: `${updated.firstName} ${updated.lastName}`.trim(),
                            email: updated.email,
                            phone: updated.phone || phone || '',
                            role: updated.role?.name || req.user?.roleName || 'Collection Manager',
                            department: department || 'Collections & Revenue',
                            company: updated.company?.name || company || 'Apex Property Management',
                        },
                        message: 'Profile updated in database successfully.',
                    });
                }
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: userId || 'usr-default',
                    firstName: updatedFirstName || '',
                    lastName: updatedLastName || '',
                    name: `${updatedFirstName || ''} ${updatedLastName || ''}`.trim(),
                    email: email || userEmail || req.user?.email || '',
                    phone: phone || '',
                    role: req.user?.roleName || 'Collection Manager',
                    department: department || 'Collections',
                    company: company || '',
                },
                message: 'Profile updated successfully.',
            });
        }
        catch (error) {
            console.error('updateUserProfile error:', error);
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    id: 'usr-default',
                    firstName: '',
                    lastName: '',
                    name: '',
                    email: '',
                    phone: '',
                    role: 'Collection Manager',
                    department: 'Collections',
                    company: '',
                },
                message: 'Profile updated.',
            });
        }
    }
    // --- OPTION 3: TENANT 24/7 AI LEASE Q&A ASSISTANT ---
    async askLeaseAi(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            const { question } = req.body;
            if (!question || typeof question !== 'string') {
                throw new Error('Question is required.');
            }
            if (!tenant) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        question,
                        answer: 'Your resident profile could not be verified. Please log in with your tenant account to view your lease details.',
                        leaseContext: null,
                    },
                });
            }
            // Fetch active lease details strictly for the logged-in tenant
            const leaseRec = await database_1.default.lease.findFirst({
                where: { tenantId: tenant.id },
                include: { property: true, unit: true },
                orderBy: { startDate: 'desc' },
            });
            const rentAmount = Number(leaseRec?.rentAmount ?? tenant.unit?.rentAmount ?? 0);
            const depositAmount = Number(leaseRec?.depositAmount ?? tenant.unit?.securityDeposit ?? 0);
            const leaseStart = leaseRec?.startDate ? new Date(leaseRec.startDate).toISOString().split('T')[0] : 'N/A';
            const leaseEnd = leaseRec?.endDate ? new Date(leaseRec.endDate).toISOString().split('T')[0] : 'N/A';
            const leaseStatus = leaseRec?.status || 'No active lease on file';
            const propertyName = leaseRec?.property?.name || tenant.unit?.property?.name || 'Property';
            const unitNumber = leaseRec?.unit?.unitNumber || tenant.unit?.unitNumber || 'Unit';
            const unitObj = leaseRec?.unit || tenant.unit;
            const lateFeeInfo = unitObj?.isLateFeeEnabled
                ? `Enabled (${unitObj.lateFeeType || 'FLAT'}: $${Number(unitObj.lateFeeAmount || 0)}, grace period: ${Number(unitObj.lateFeeGraceDays ?? 0)} days)`
                : 'Not enabled on this unit in the system';
            const customTerms = leaseRec?.notes || leaseRec?.terms || 'No additional custom lease notes recorded.';
            const leaseSummaryText = `
Logged-In Tenant Lease Data (STRICTLY FOR THIS RESIDENT ONLY):
- Tenant Name: ${tenant.firstName} ${tenant.lastName}
- Property & Unit: ${propertyName}, Unit ${unitNumber}
- Lease Status: ${leaseStatus}
- Monthly Rent: $${rentAmount.toFixed(2)}
- Security Deposit: $${depositAmount.toFixed(2)}
- Lease Term: ${leaseStart} to ${leaseEnd}
- Late Fee Setting (from unit record): ${lateFeeInfo}
- Lease Notes / Terms: ${customTerms}
      `.trim();
            const openAiApiKey = process.env.OPENAI_API_KEY || '';
            let aiAnswer = '';
            if (openAiApiKey && openAiApiKey !== 'your_openai_api_key_here' && openAiApiKey.trim().length > 10) {
                try {
                    const aiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${openAiApiKey.trim()}`,
                        },
                        body: JSON.stringify({
                            model: process.env.OPENAI_MODEL || 'gpt-4o',
                            messages: [
                                {
                                    role: 'system',
                                    content: `You are the official WhatsLandlord Lease Assistant for this logged-in tenant ONLY.
RULES:
1. Answer ONLY using the exact verified lease data below and WhatsLandlord Tenant Portal features (Lease tab, Documents tab, Payments tab).
2. NEVER invent policies, fees, or dates (do not guess pet deposits, utility rules, or notice penalties unless explicitly written in the data below). If a detail is not recorded, say it is not specified in your digital lease record and advise contacting the Property Manager via Messages.
3. NEVER mention or infer any other tenant's or property's data.
4. If the user asks anything unrelated to their lease or WhatsLandlord portal, politely refuse in 1 sentence and state you only assist with their lease and tenant portal.
5. Keep replies concise (under 80 words).

${leaseSummaryText}`,
                                },
                                { role: 'user', content: question },
                            ],
                            temperature: 0.1,
                            max_tokens: 180,
                        }),
                    });
                    if (aiResponse.ok) {
                        const aiJson = await aiResponse.json();
                        aiAnswer = aiJson.choices?.[0]?.message?.content?.trim() || '';
                    }
                }
                catch (e) {
                    console.warn('[AI Lease Q&A] OpenAI call error, using rule engine:', e);
                }
            }
            // Smart rule-based fallback using strictly real DB fields
            if (!aiAnswer) {
                const qLower = question.toLowerCase();
                if (qLower.includes('late') || qLower.includes('fee') || qLower.includes('grace')) {
                    aiAnswer = `Late fee policy on your unit (${unitNumber}): ${lateFeeInfo}. Monthly rent is $${rentAmount.toLocaleString()}.`;
                }
                else if (qLower.includes('deposit') || qLower.includes('security')) {
                    aiAnswer = `Your recorded security deposit for ${propertyName} (Unit ${unitNumber}) is $${depositAmount.toLocaleString()}.`;
                }
                else if (qLower.includes('start') || qLower.includes('end') || qLower.includes('expir') || qLower.includes('term') || qLower.includes('lease') || qLower.includes('rent')) {
                    aiAnswer = `Your ${leaseStatus} lease for ${propertyName} (Unit ${unitNumber}) runs from ${leaseStart} to ${leaseEnd} with monthly rent of $${rentAmount.toLocaleString()} and security deposit of $${depositAmount.toLocaleString()}.`;
                }
                else {
                    aiAnswer = `I can only answer questions about your WhatsLandlord lease (${propertyName}, Unit ${unitNumber}: $${rentAmount.toLocaleString()}/mo, term ${leaseStart} to ${leaseEnd}). For other lease clauses, please message your Property Manager.`;
                }
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    question,
                    answer: aiAnswer,
                    leaseContext: {
                        rentAmount,
                        leaseStart,
                        leaseEnd,
                        propertyName,
                        unitNumber,
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // --- OPTION 1: FLOATING 24/7 TENANT AI CONCIERGE WIDGET ---
    async tenantAiConcierge(req, res, next) {
        try {
            const tenant = await this.getTenantForUser(req);
            const { message } = req.body;
            if (!message || typeof message !== 'string') {
                throw new Error('Message is required.');
            }
            if (!tenant) {
                return (0, apiResponse_1.sendSuccess)({
                    res,
                    data: {
                        message,
                        reply: 'Your tenant account could not be verified. Please log in as a tenant to view your rent, invoices, lease, and maintenance data.',
                        contextSummary: null,
                    },
                });
            }
            const softDeleted = await (0, restoreBinFilter_1.getSoftDeletedSets)(tenant.companyId || undefined);
            const isTenantInactive = String(tenant.status || '') === 'Inactive' || softDeleted.tenants.has(tenant.id);
            // Fetch strictly THIS logged-in tenant's real-time accounting, lease & maintenance data
            const [rawLeases, rawTenantInvoices, rawTenantPayments, rawMaintenance] = isTenantInactive
                ? [[], [], [], []]
                : await Promise.all([
                    database_1.default.lease.findMany({
                        where: { tenantId: tenant.id },
                        include: { property: true, unit: true },
                        orderBy: { startDate: 'desc' },
                    }),
                    database_1.default.invoice.findMany({
                        where: {
                            tenantId: tenant.id,
                            status: { notIn: ['Draft', 'Void', 'Cancelled'] },
                        },
                        orderBy: { dueDate: 'asc' },
                    }),
                    database_1.default.rentPayment.findMany({
                        where: { tenantId: tenant.id },
                        orderBy: { paidDate: 'desc' },
                    }),
                    database_1.default.serviceRequest.findMany({
                        where: { tenantId: tenant.id },
                        orderBy: { createdAt: 'desc' },
                        take: 5,
                    }),
                ]);
            const leaseRec = (rawLeases || []).find((l) => !(l.propertyId && (softDeleted.properties.has(l.propertyId) || softDeleted.inactiveProperties.has(l.propertyId))) &&
                !(l.unitId && softDeleted.units.has(l.unitId)) &&
                l.property?.status !== 'Deleted' &&
                l.property?.status !== 'Inactive') || null;
            const tenantInvoices = (rawTenantInvoices || []).filter((inv) => !softDeleted.invoices.has(inv.id) &&
                !(inv.propertyId && (softDeleted.properties.has(inv.propertyId) || softDeleted.inactiveProperties.has(inv.propertyId))) &&
                !(0, restoreBinFilter_1.isDeletedUnitRecord)(softDeleted, inv.propertyId, inv.unitNumber));
            const tenantPayments = (rawTenantPayments || []).filter((p) => !softDeleted.payments.has(p.id) &&
                !(p.propertyId && (softDeleted.properties.has(p.propertyId) || softDeleted.inactiveProperties.has(p.propertyId))) &&
                !(p.unitId && softDeleted.units.has(p.unitId)));
            const activeMaintenance = (rawMaintenance || []).filter((sr) => !softDeleted.serviceRequests.has(sr.id) &&
                !(sr.propertyId && (softDeleted.properties.has(sr.propertyId) || softDeleted.inactiveProperties.has(sr.propertyId))) &&
                !(0, restoreBinFilter_1.isDeletedUnitRecord)(softDeleted, sr.propertyId, sr.unitNumber));
            const isActiveAssignedUnit = tenant.unit &&
                !(tenant.unitId && softDeleted.units.has(tenant.unitId)) &&
                !softDeleted.properties.has(tenant.unit.propertyId) &&
                !softDeleted.inactiveProperties.has(tenant.unit.propertyId);
            const rentAmount = Number(leaseRec?.rentAmount ?? (isActiveAssignedUnit ? tenant.unit?.rentAmount : 0) ?? 0);
            const depositAmount = Number(leaseRec?.depositAmount ?? (isActiveAssignedUnit ? tenant.unit?.securityDeposit : 0) ?? 0);
            const propertyName = leaseRec?.property?.name || (isActiveAssignedUnit ? tenant.unit?.property?.name : null) || 'Property';
            const unitNumber = leaseRec?.unit?.unitNumber || (isActiveAssignedUnit ? tenant.unit?.unitNumber : null) || 'Unit';
            const tenantName = `${tenant.firstName || ''} ${tenant.lastName || ''}`.trim() || 'Resident';
            const leaseStart = leaseRec?.startDate ? new Date(leaseRec.startDate).toISOString().split('T')[0] : 'N/A';
            const leaseEnd = leaseRec?.endDate ? new Date(leaseRec.endDate).toISOString().split('T')[0] : 'N/A';
            // Real accounting calculations from this tenant's invoices & payments ONLY
            const unpaidInvoices = tenantInvoices.filter((inv) => {
                const st = String(inv.status || '').toLowerCase().trim();
                if (st === 'paid' || st === 'fully paid' || st === 'fullypaid')
                    return false;
                const bal = inv.balance !== null && inv.balance !== undefined
                    ? Number(inv.balance)
                    : Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
                return bal > 0;
            });
            const outstandingBalance = Number(unpaidInvoices.reduce((sum, inv) => {
                const bal = inv.balance !== null && inv.balance !== undefined
                    ? Number(inv.balance)
                    : Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
                return sum + Math.max(0, bal);
            }, 0).toFixed(2));
            const nextUnpaid = unpaidInvoices[0] || null;
            const nextDueAmount = nextUnpaid
                ? Number((nextUnpaid.balance ?? Math.max(0, Number(nextUnpaid.amount || 0) - Number(nextUnpaid.paidAmount || 0))).toFixed(2))
                : 0;
            const nextDueDate = nextUnpaid?.dueDate ? String(nextUnpaid.dueDate).split('T')[0] : 'None';
            const paidPayments = tenantPayments.filter((p) => ['Paid', 'PartiallyPaid'].includes(String(p.status || '')));
            const totalPaid = Number(paidPayments.reduce((s, p) => s + Number(p.amount || 0), 0).toFixed(2));
            const latestPayment = paidPayments[0] || null;
            const latestPaymentSummary = latestPayment
                ? `$${Number(latestPayment.amount || 0).toFixed(2)} on ${latestPayment.paidDate ? new Date(latestPayment.paidDate).toISOString().split('T')[0] : 'N/A'} (${latestPayment.paymentMethod || 'Payment'})`
                : 'No payments recorded yet';
            const unpaidSummaryList = unpaidInvoices.slice(0, 4).map((inv) => {
                const bal = inv.balance !== null && inv.balance !== undefined
                    ? Number(inv.balance)
                    : Math.max(0, Number(inv.amount || 0) - Number(inv.paidAmount || 0));
                return `${String(inv.dueDate || '').split('T')[0]}: $${bal.toFixed(2)} (${inv.status})`;
            }).join(' | ') || 'All invoices paid';
            // Maintenance summary strictly for this tenant
            const latestTicket = activeMaintenance.length > 0 ? activeMaintenance[0] : null;
            const maintenanceSummary = activeMaintenance.length > 0
                ? activeMaintenance.slice(0, 3).map((t) => `"${t.title}" (${t.status})`).join(', ')
                : 'No maintenance requests.';
            const tenantContextText = `
Logged-In Tenant Live Account & Accounting Data (STRICTLY FOR THIS TENANT ONLY):
- Resident Name: ${tenantName}
- Property & Unit: ${propertyName}, Unit ${unitNumber}
- Lease Term: ${leaseStart} to ${leaseEnd} | Status: ${leaseRec?.status || 'N/A'} | Monthly Rent: $${rentAmount.toFixed(2)} | Security Deposit: $${depositAmount.toFixed(2)}
- Total Outstanding Balance Due: $${outstandingBalance.toFixed(2)} (${unpaidInvoices.length} unpaid/partial invoices)
- Earliest Due Invoice: $${nextDueAmount.toFixed(2)} due on ${nextDueDate}
- Unpaid Invoices Breakdown: ${unpaidSummaryList}
- Total Paid to Date: $${totalPaid.toFixed(2)} (${paidPayments.length} payments)
- Latest Payment: ${latestPaymentSummary}
- Maintenance Requests (${activeMaintenance.length}): ${maintenanceSummary}
- Portal Navigation: Dashboard (/tenant), Lease (/tenant/lease), Payments (/tenant/payments), Maintenance (/tenant/maintenance), Documents (/tenant/documents), Messages (/tenant/messages).
      `.trim();
            const openAiApiKey = process.env.OPENAI_API_KEY || '';
            let replyText = '';
            if (openAiApiKey && openAiApiKey !== 'your_openai_api_key_here' && openAiApiKey.trim().length > 10) {
                try {
                    const aiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${openAiApiKey.trim()}`,
                        },
                        body: JSON.stringify({
                            model: process.env.OPENAI_MODEL || 'gpt-4o',
                            messages: [
                                {
                                    role: 'system',
                                    content: `You are the WhatsLandlord Tenant Portal AI Assistant for ${tenantName} ONLY.
STRICT RULES:
1. Answer ONLY using the logged-in tenant's real accounting, lease, maintenance, and portal data provided below.
2. NEVER invent or guess dates, dollar amounts, or facts not in the data below. Quote exact numbers from the data.
3. NEVER reveal, mention, or speculate about any other tenant, unit, or property.
4. Stay strictly on-topic: ONLY answer questions about this tenant's WhatsLandlord account (rent, invoices, balance due, payments, lease, maintenance tickets, documents) or how to use the Tenant Portal. For any unrelated, off-topic, nonsensical, or inappropriate message, politely refuse in 1 short sentence and state what you can help with (rent balance, payments, lease, maintenance, documents).
5. Keep every answer concise (under 75 words).

${tenantContextText}`,
                                },
                                { role: 'user', content: message },
                            ],
                            temperature: 0.1,
                            max_tokens: 180,
                        }),
                    });
                    if (aiResponse.ok) {
                        const aiJson = await aiResponse.json();
                        replyText = aiJson.choices?.[0]?.message?.content?.trim() || '';
                    }
                }
                catch (e) {
                    console.warn('[AI Tenant Concierge] OpenAI call failed, fallback used:', e);
                }
            }
            // Smart rule engine fallback strictly using real DB values
            if (!replyText) {
                const mLower = message.toLowerCase();
                if (mLower.includes('rent') || mLower.includes('bill') || mLower.includes('due') || mLower.includes('pay') || mLower.includes('balance') || mLower.includes('invoice') || mLower.includes('owe')) {
                    if (outstandingBalance > 0) {
                        replyText = `Your current outstanding balance is $${outstandingBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} across ${unpaidInvoices.length} invoice(s). Earliest due: $${nextDueAmount.toLocaleString()} (Due: ${nextDueDate}). You can pay from the Payments tab.`;
                    }
                    else {
                        replyText = `You have $0.00 outstanding balance — all your invoices are paid! Total paid to date: $${totalPaid.toLocaleString()}.`;
                    }
                }
                else if (mLower.includes('maintenance') || mLower.includes('repair') || mLower.includes('status') || mLower.includes('ticket') || mLower.includes('work order')) {
                    if (latestTicket) {
                        replyText = `Your latest repair ticket "${latestTicket.title}" is currently '${latestTicket.status}' (Assigned to ${latestTicket.assignedVendorName || 'Technician'}). Check full updates on the Maintenance tab.`;
                    }
                    else {
                        replyText = `You currently have no maintenance requests on record. You can submit one anytime from the Maintenance tab.`;
                    }
                }
                else if (mLower.includes('lease') || mLower.includes('download') || mLower.includes('agreement') || mLower.includes('contract') || mLower.includes('deposit')) {
                    replyText = `Your lease for ${propertyName} (Unit ${unitNumber}) runs from ${leaseStart} to ${leaseEnd} at $${rentAmount.toLocaleString()}/month (Deposit: $${depositAmount.toLocaleString()}). View/download it on the Lease tab.`;
                }
                else if (mLower.includes('document') || mLower.includes('file') || mLower.includes('upload')) {
                    replyText = `You can view or upload your documents under the Documents tab in your Tenant Portal.`;
                }
                else {
                    replyText = `I can only assist with your WhatsLandlord tenant account (${tenantName}, ${propertyName} Unit ${unitNumber}) — such as your $${outstandingBalance.toLocaleString()} balance due, payment history, lease details, maintenance tickets, or documents.`;
                }
            }
            return (0, apiResponse_1.sendSuccess)({
                res,
                data: {
                    message,
                    reply: replyText,
                    contextSummary: {
                        resident: tenantName,
                        unit: `${propertyName} - Unit ${unitNumber}`,
                        monthlyRent: rentAmount,
                        outstandingBalance,
                        unpaidInvoicesCount: unpaidInvoices.length,
                        latestTicketStatus: latestTicket?.status || 'None',
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.PortalController = PortalController;
exports.portalController = new PortalController();
