"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.smsService = exports.SmsService = void 0;
const database_1 = __importDefault(require("../config/database"));
const smsConsentHelper_1 = require("../utils/smsConsentHelper");
function normalizePhoneNumber(raw) {
    if (!raw)
        return null;
    const trimmed = String(raw).trim();
    if (!trimmed)
        return null;
    const hasPlus = trimmed.startsWith('+');
    const digits = trimmed.replace(/\D/g, '').replace(/^0+/, '');
    if (!digits || digits.length < 10)
        return null;
    if (hasPlus)
        return `+${digits}`;
    if (digits.length === 10)
        return `+1${digits}`;
    return `+${digits}`;
}
class SmsService {
    /**
     * Send an SMS using the global platform Twilio configuration from environment variables.
     * Never throws; returns a structured result so callers are never blocked.
     */
    async sendSms(options) {
        const { companyId, to, body } = options;
        const normalizedTo = normalizePhoneNumber(to);
        if (!normalizedTo) {
            return { success: false, reason: `Invalid or missing recipient phone number: ${to || 'empty'}` };
        }
        const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim() || '';
        const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || '';
        const fromNumber = process.env.TWILIO_FROM_NUMBER?.trim() || '';
        if (!accountSid || !authToken || !fromNumber) {
            console.log(`[Twilio SMS] Global TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER not configured. Skipping SMS to ${normalizedTo}.`);
            return { success: false, reason: 'Global Twilio SMS environment variables are not configured.' };
        }
        try {
            const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
            const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
            const formBody = new URLSearchParams({
                To: normalizedTo,
                From: fromNumber,
                Body: body,
            });
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    Authorization: `Basic ${auth}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: formBody.toString(),
            });
            const data = await response.json().catch(() => ({}));
            if (response.ok) {
                console.log(`[Twilio SMS] Sent SMS (${data?.sid || 'ok'}) to ${normalizedTo} for company ${companyId || 'global'}.`);
                return { success: true, sid: data?.sid };
            }
            const errMsg = data?.message || `Twilio returned status ${response.status}`;
            console.error(`[Twilio SMS] Failed to send SMS to ${normalizedTo}: ${errMsg}`);
            return { success: false, reason: errMsg };
        }
        catch (error) {
            console.error(`[Twilio SMS] Network / execution error for ${normalizedTo}:`, error?.message || error);
            return { success: false, reason: error?.message || 'Failed to send SMS via Twilio.' };
        }
    }
    /**
     * 1. Tenant Welcome SMS (sent when a new Tenant is created or added as Occupied during Unit creation)
     */
    async sendTenantWelcomeSms(companyId, tenant, rawPassword) {
        try {
            if (!tenant?.phone)
                return { success: false, reason: 'Tenant has no phone number.' };
            const consented = await (0, smsConsentHelper_1.hasActiveSmsConsent)(tenant.id);
            if (!consented) {
                console.log(`[Twilio SMS] Tenant ${tenant.id} has not opted in to SMS. Skipping Welcome SMS.`);
                return { success: false, reason: 'Tenant has not opted in to SMS notifications.' };
            }
            const company = companyId
                ? await database_1.default.company.findUnique({ where: { id: companyId }, select: { name: true } }).catch(() => null)
                : null;
            const companyName = company?.name || 'WhatsLandlord';
            const firstName = tenant.firstName || 'Resident';
            const loginInfo = tenant.email
                ? rawPassword
                    ? ` Login Email: ${tenant.email}, Password: ${rawPassword}.`
                    : ` Login Email: ${tenant.email}.`
                : '';
            const body = `Welcome ${firstName} to ${companyName}! Your tenant portal account is ready.${loginInfo}`;
            return await this.sendSms({ companyId, to: tenant.phone, body });
        }
        catch (err) {
            console.error('[Twilio SMS] sendTenantWelcomeSms error:', err?.message || err);
            return { success: false, reason: err?.message || 'Unknown error' };
        }
    }
    /**
     * 2. Lease Created SMS (sent when a new Lease Agreement is created)
     */
    async sendLeaseCreatedSms(companyId, leaseId) {
        try {
            const lease = await database_1.default.lease.findFirst({
                where: { id: leaseId, companyId },
                include: {
                    tenant: true,
                    property: true,
                    unit: true,
                },
            });
            if (!lease?.tenant?.phone) {
                return { success: false, reason: 'Lease tenant has no phone number.' };
            }
            const consented = await (0, smsConsentHelper_1.hasActiveSmsConsent)(lease.tenant.id);
            if (!consented) {
                console.log(`[Twilio SMS] Tenant ${lease.tenant.id} has not opted in to SMS. Skipping Lease Created SMS.`);
                return { success: false, reason: 'Tenant has not opted in to SMS notifications.' };
            }
            const unitLabel = lease.unit?.unitNumber ? `Unit ${String(lease.unit.unitNumber).replace(/^unit\s+/i, '').trim()}` : 'your unit';
            const propertyName = lease.property?.name || 'your property';
            const rent = Number(lease.rentAmount || 0).toLocaleString();
            const startDate = lease.startDate ? new Date(lease.startDate).toISOString().split('T')[0] : 'N/A';
            const body = `Hello ${lease.tenant.firstName || 'Resident'}, your lease for ${unitLabel} at ${propertyName} has been created. Rent: $${rent}/mo, Start Date: ${startDate}.`;
            return await this.sendSms({ companyId, to: lease.tenant.phone, body });
        }
        catch (err) {
            console.error('[Twilio SMS] sendLeaseCreatedSms error:', err?.message || err);
            return { success: false, reason: err?.message || 'Unknown error' };
        }
    }
    /**
     * 3. Invoice Generated SMS (sent on manual invoice create/send or current-month auto-billing cron)
     */
    async sendInvoiceGeneratedSms(companyId, invoice) {
        try {
            if (!invoice?.tenantId || invoice.tenantId === 'default') {
                return { success: false, reason: 'No valid tenantId on invoice.' };
            }
            const tenant = await database_1.default.tenant.findFirst({
                where: { id: invoice.tenantId, companyId },
                select: { id: true, firstName: true, phone: true },
            });
            if (!tenant?.phone) {
                return { success: false, reason: 'Invoice tenant has no phone number.' };
            }
            const consented = await (0, smsConsentHelper_1.hasActiveSmsConsent)(tenant.id);
            if (!consented) {
                console.log(`[Twilio SMS] Tenant ${tenant.id} has not opted in to SMS. Skipping Invoice SMS.`);
                return { success: false, reason: 'Tenant has not opted in to SMS notifications.' };
            }
            const amount = Number(invoice.balance ?? invoice.amount ?? 0).toLocaleString();
            const dueDate = invoice.dueDate ? String(invoice.dueDate).split('T')[0] : 'N/A';
            const unitLabel = invoice.unitNumber ? ` (${invoice.unitNumber})` : '';
            const body = `Hello ${tenant.firstName || 'Resident'}, a new invoice of $${amount}${unitLabel} has been generated. Due Date: ${dueDate}. Please log in to your portal to view details.`;
            return await this.sendSms({ companyId, to: tenant.phone, body });
        }
        catch (err) {
            console.error('[Twilio SMS] sendInvoiceGeneratedSms error:', err?.message || err);
            return { success: false, reason: err?.message || 'Unknown error' };
        }
    }
}
exports.SmsService = SmsService;
exports.smsService = new SmsService();
