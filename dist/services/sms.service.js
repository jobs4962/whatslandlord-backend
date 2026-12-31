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
    async sendSms(options, pin) {
        const { companyId, to, body } = options;
        const normalizedTo = normalizePhoneNumber(to);
        if (!normalizedTo) {
            return { success: false, reason: `Invalid or missing recipient phone number: ${to || 'empty'}` };
        }
        const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim() || '';
        const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || '';
        let fromNumber = process.env.TWILIO_FROM_NUMBER?.trim() || '';
        if (pin) {
            // The default sender is unrelated to the resident's assigned line.
            const rules = JSON.parse(process.env.WL_NOTICE_PROGRAMS || '[]');
            const scoped = Array.isArray(rules) ? rules.filter(p => p.companyId === companyId) : [];
            const p = scoped[0];
            if (process.env.WL_NOTICE_CONFIRMATIONS_ENABLED !== 'true' || scoped.length !== 1 ||
                !Number.isSafeInteger(pin.expires) || pin.expires <= Date.now() || pin.accountSid !== accountSid ||
                !companyId || !p || JSON.stringify(p) !== pin.program || p.from !== pin.from ||
                p.accountSid !== accountSid || p.reviewUntil <= Date.now() ||
                (pin.kind === 'notice' ? pin.recipient !== normalizedTo : p.confirmationBody !== body) ||
                p.keywordOwner !== 'TWILIO' || p.noticeScope !== true || normalizedTo !== to) {
                return { success: false, reason: 'Notice sender mismatch or expired verification' };
            }
            fromNumber = pin.from;
        }
        if (!accountSid || !authToken || !fromNumber) {
            if (pin)
                return { success: false, reason: 'Notice sender unavailable' };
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
                ...(pin ? { redirect: 'error', signal: AbortSignal.timeout(5000) } : {}),
            });
            const data = await response.json().catch(() => ({}));
            if (pin) {
                const ok = response.ok && typeof data?.sid === 'string' && /^SM[0-9a-f]{32}$/i.test(data.sid) && data.account_sid === pin.accountSid && data.from === pin.from &&
                    data.to === normalizedTo && ['accepted', 'queued', 'sending', 'sent', 'delivered'].includes(data.status);
                return ok ? { success: true, sid: data.sid } : { success: false, reason: 'Reconcile notice' };
            }
            if (response.ok) {
                console.log(`[Twilio SMS] Sent SMS (${data?.sid || 'ok'}) to ${normalizedTo} for company ${companyId || 'global'}.`);
                return { success: true, sid: data?.sid };
            }
            const errMsg = data?.message || `Twilio returned status ${response.status}`;
            console.error(`[Twilio SMS] Failed to send SMS to ${normalizedTo}: ${errMsg}`);
            return { success: false, reason: errMsg };
        }
        catch (error) {
            if (pin)
                return { success: false, reason: 'Notice outcome unknown' };
            console.error(`[Twilio SMS] Network / execution error for ${normalizedTo}:`, error?.message || error);
            return { success: false, reason: error?.message || 'Failed to send SMS via Twilio.' };
        }
    }
    // Only existing server-generated notification events reach this helper.
    // A missing decision never falls back to the unrelated platform number.
    async notice(companyId, tenant, body, leaseId) {
        if (process.env.WL_NOTICE_CONFIRMATIONS_ENABLED !== 'true') {
            // Only a completely unconfigured legacy installation retains its previous transport.
            if (process.env.WL_NOTICE_CONFIRMATIONS_ENABLED !== undefined || process.env.WL_NOTICE_PROGRAMS !== undefined) {
                return { success: false, reason: 'NOTICE_HELD' };
            }
            return this.sendSms({ companyId, to: tenant.phone, body });
        }
        const { allowRecurring } = require('../../ops/wl-notice-recurring.cjs');
        const pin = await allowRecurring({ prisma: database_1.default, companyId, tenantId: tenant.id, phone: tenant.phone, leaseId });
        if (!pin)
            return { success: false, reason: 'NOTICE_HELD' };
        const brand = JSON.parse(pin.program).sender;
        return this.sendSms({ companyId, to: pin.recipient, body: brand + ': ' + body }, pin);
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
            // Credentials and sign-in links must never enter SMS.
            const body = `Welcome ${firstName} to ${companyName}! Your tenant portal account is ready.`;
            return await this.notice(companyId, tenant, body);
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
                select: {
                    id: true, rentAmount: true, startDate: true,
                    tenant: { select: { id: true, firstName: true, phone: true } },
                    property: { select: { name: true } },
                    unit: { select: { unitNumber: true } },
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
            return await this.notice(companyId, lease.tenant, body, lease.id);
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
            return await this.notice(companyId, tenant, body, invoice.leaseId ?? undefined);
        }
        catch (err) {
            console.error('[Twilio SMS] sendInvoiceGeneratedSms error:', err?.message || err);
            return { success: false, reason: err?.message || 'Unknown error' };
        }
    }
}
exports.SmsService = SmsService;
exports.smsService = new SmsService();
