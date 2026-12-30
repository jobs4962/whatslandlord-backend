"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensureDirectSmsTable = ensureDirectSmsTable;
exports.normalizeDirectSmsPhone = normalizeDirectSmsPhone;
exports.getTwilioConfigStatus = getTwilioConfigStatus;
exports.getTenantDirectSmsThread = getTenantDirectSmsThread;
exports.sendDirectTenantSms = sendDirectTenantSms;
exports.recordInboundDirectSms = recordInboundDirectSms;
exports.updateDirectSmsStatus = updateDirectSmsStatus;
const crypto_1 = __importDefault(require("crypto"));
const database_1 = __importDefault(require("../config/database"));
const smsConsentHelper_1 = require("./smsConsentHelper");
let directSmsTableReady = false;
async function ensureDirectSmsTable() {
    if (directSmsTableReady)
        return;
    await database_1.default.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS direct_sms_messages (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      companyId VARCHAR(64) NOT NULL,
      tenantId VARCHAR(64) NOT NULL,
      direction VARCHAR(16) NOT NULL,
      phoneNumber VARCHAR(32) NOT NULL,
      body TEXT NOT NULL,
      twilioSid VARCHAR(64) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'sent',
      errorMessage VARCHAR(255) NULL,
      sentByUserId VARCHAR(64) NULL,
      createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      INDEX idx_direct_sms_company_tenant (companyId, tenantId, createdAt),
      INDEX idx_direct_sms_phone (phoneNumber),
      INDEX idx_direct_sms_sid (twilioSid)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
    directSmsTableReady = true;
}
function normalizeDirectSmsPhone(raw) {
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
function getTwilioConfigStatus() {
    const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim() || '';
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || '';
    const fromNumber = process.env.TWILIO_FROM_NUMBER?.trim() || '';
    return {
        configured: Boolean(accountSid && authToken && fromNumber),
        accountSid,
        authToken,
        fromNumber,
    };
}
async function getTenantDirectSmsThread(companyId, tenantId) {
    await ensureDirectSmsTable();
    const tenant = await database_1.default.tenant.findFirst({
        where: { id: tenantId, companyId },
        select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
        },
    });
    if (!tenant) {
        return null;
    }
    const [messages, consented] = await Promise.all([
        database_1.default.$queryRawUnsafe(`SELECT id, companyId, tenantId, direction, phoneNumber, body, twilioSid, status, errorMessage, sentByUserId, createdAt
       FROM direct_sms_messages
       WHERE companyId = ? AND tenantId = ?
       ORDER BY createdAt ASC
       LIMIT 200`, companyId, tenantId),
        (0, smsConsentHelper_1.hasActiveSmsConsent)(tenant.id),
    ]);
    const { configured } = getTwilioConfigStatus();
    return {
        tenant,
        phone: tenant.phone || '',
        smsOptIn: consented,
        configured,
        messages: messages || [],
    };
}
async function sendDirectTenantSms(options) {
    await ensureDirectSmsTable();
    const { companyId, tenantId, sentByUserId } = options;
    const messageBody = String(options.body || '').trim();
    if (!messageBody) {
        return { ok: false, statusCode: 400, error: 'Message text cannot be empty.' };
    }
    if (messageBody.length > 1600) {
        return { ok: false, statusCode: 400, error: 'Message is too long (max 1600 characters).' };
    }
    const tenant = await database_1.default.tenant.findFirst({
        where: { id: tenantId, companyId },
        select: { id: true, firstName: true, lastName: true, phone: true },
    });
    if (!tenant) {
        return { ok: false, statusCode: 404, error: 'Tenant not found in your company.' };
    }
    const normalizedTo = normalizeDirectSmsPhone(tenant.phone);
    if (!normalizedTo) {
        return { ok: false, statusCode: 400, error: 'Tenant does not have a valid phone number.' };
    }
    const consented = await (0, smsConsentHelper_1.hasActiveSmsConsent)(tenant.id);
    if (!consented) {
        return {
            ok: false,
            statusCode: 403,
            error: 'Tenant has not opted in to SMS notifications.',
        };
    }
    const { configured, accountSid, authToken, fromNumber } = getTwilioConfigStatus();
    if (!configured) {
        return {
            ok: false,
            statusCode: 503,
            error: 'Twilio SMS is not configured on the server.',
        };
    }
    const id = `dsms-${crypto_1.default.randomUUID()}`;
    const now = new Date();
    let status = 'failed';
    let twilioSid = null;
    let errorMessage = null;
    try {
        const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
        const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
        const formBody = new URLSearchParams({
            To: normalizedTo,
            From: fromNumber,
            Body: messageBody,
        });
        const statusCallbackUrl = process.env.TWILIO_DIRECT_SMS_STATUS_URL?.trim();
        if (statusCallbackUrl) {
            formBody.append('StatusCallback', statusCallbackUrl);
        }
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
            twilioSid = data?.sid || null;
            status = data?.status || 'sent';
        }
        else {
            status = 'failed';
            const code = data?.code ? ` (${data.code})` : '';
            errorMessage = String((data?.message || `Twilio HTTP ${response.status}`) + code).slice(0, 250);
        }
    }
    catch (err) {
        status = 'failed';
        errorMessage = String(err?.message || 'Network error while sending SMS.').slice(0, 250);
    }
    await database_1.default.$executeRawUnsafe(`INSERT INTO direct_sms_messages
      (id, companyId, tenantId, direction, phoneNumber, body, twilioSid, status, errorMessage, sentByUserId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, companyId, tenantId, 'OUTBOUND', normalizedTo, messageBody, twilioSid, status, errorMessage, sentByUserId || null, now);
    const saved = {
        id,
        companyId,
        tenantId,
        direction: 'OUTBOUND',
        phoneNumber: normalizedTo,
        body: messageBody,
        twilioSid,
        status,
        errorMessage,
        sentByUserId: sentByUserId || null,
        createdAt: now.toISOString(),
    };
    if (status === 'failed') {
        return { ok: false, statusCode: 502, error: errorMessage || 'Failed to send SMS.', message: saved };
    }
    return { ok: true, statusCode: 201, message: saved };
}
async function recordInboundDirectSms(payload) {
    await ensureDirectSmsTable();
    const normalizedFrom = normalizeDirectSmsPhone(payload.from);
    const text = String(payload.body || '').trim();
    const messageSid = String(payload.messageSid || '').trim() || null;
    if (!normalizedFrom || !text) {
        return { saved: false, reason: 'missing_fields' };
    }
    // Idempotency: ignore duplicate webhook retries for same MessageSid
    if (messageSid) {
        const existing = (await database_1.default.$queryRawUnsafe(`SELECT id FROM direct_sms_messages WHERE twilioSid = ? LIMIT 1`, messageSid));
        if (existing && existing.length > 0) {
            return { saved: false, reason: 'duplicate' };
        }
    }
    // Match tenant by last 10 digits or normalized exact match
    const digitsOnly = normalizedFrom.replace(/\D/g, '');
    const last10 = digitsOnly.slice(-10);
    const candidates = (await database_1.default.$queryRawUnsafe(`SELECT id, companyId, phone FROM tenants
     WHERE phone IS NOT NULL AND phone != ''
     AND (REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '+', ''), '-', ''), ' ', ''), '(', ''), ')', '') LIKE ?)
     ORDER BY updatedAt DESC
     LIMIT 10`, `%${last10}`));
    if (!candidates || candidates.length === 0) {
        return { saved: false, reason: 'tenant_not_found' };
    }
    // Prefer the tenant who most recently had an outbound direct SMS thread
    let chosen = candidates[0];
    if (candidates.length > 1) {
        const recentRows = (await database_1.default.$queryRawUnsafe(`SELECT tenantId, companyId FROM direct_sms_messages
       WHERE phoneNumber = ? OR phoneNumber LIKE ?
       ORDER BY createdAt DESC LIMIT 1`, normalizedFrom, `%${last10}`));
        if (recentRows && recentRows.length > 0) {
            const match = candidates.find((c) => c.id === recentRows[0].tenantId && c.companyId === recentRows[0].companyId);
            if (match)
                chosen = match;
        }
    }
    const id = `dsms-${crypto_1.default.randomUUID()}`;
    await database_1.default.$executeRawUnsafe(`INSERT INTO direct_sms_messages
      (id, companyId, tenantId, direction, phoneNumber, body, twilioSid, status, errorMessage, sentByUserId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, chosen.companyId, chosen.id, 'INBOUND', normalizedFrom, text, messageSid, 'received', null, null, new Date());
    return { saved: true, id, tenantId: chosen.id, companyId: chosen.companyId };
}
async function updateDirectSmsStatus(payload) {
    await ensureDirectSmsTable();
    const sid = String(payload.messageSid || '').trim();
    const status = String(payload.status || '').trim().toLowerCase();
    if (!sid || !status)
        return { updated: false };
    const errMsg = payload.errorCode || payload.errorMessage
        ? String(`${payload.errorMessage || 'Delivery failed'}${payload.errorCode ? ` (${payload.errorCode})` : ''}`).slice(0, 250)
        : null;
    await database_1.default.$executeRawUnsafe(`UPDATE direct_sms_messages
     SET status = ?, errorMessage = COALESCE(?, errorMessage)
     WHERE twilioSid = ?`, status, errMsg, sid);
    return { updated: true };
}
