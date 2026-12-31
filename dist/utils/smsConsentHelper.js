"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SMS_TERMS_URL = exports.SMS_PRIVACY_POLICY_URL = exports.SMS_DISCLOSURE_VERSION = void 0;
exports.ensureSmsConsentTables = ensureSmsConsentTables;
exports.recordSmsConsent = recordSmsConsent;
exports.hasActiveSmsConsent = hasActiveSmsConsent;
exports.getSmsConsentStatus = getSmsConsentStatus;
const crypto_1 = __importDefault(require("crypto"));
const database_1 = __importDefault(require("../config/database"));
exports.SMS_DISCLOSURE_VERSION = 'v1.0';
exports.SMS_PRIVACY_POLICY_URL = 'https://property.whatslandlord.com/privacy-policy';
exports.SMS_TERMS_URL = 'https://property.whatslandlord.com/sms-terms';
let ensured = false;
/**
 * Idempotently ensures the `smsOptIn` column on `tenants` and the `sms_consent_logs`
 * audit history table exist. Safe to run on startup against live MySQL databases.
 */
async function ensureSmsConsentTables() {
    if (ensured)
        return;
    try {
        // 1. Add smsOptIn column to tenants if missing
        await database_1.default.$executeRawUnsafe(`
      ALTER TABLE tenants ADD COLUMN smsOptIn TINYINT(1) NOT NULL DEFAULT 0;
    `).catch(() => {
            // Column already exists
        });
        // 2. Create immutable SMS consent audit history table
        await database_1.default.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS sms_consent_logs (
        id VARCHAR(64) NOT NULL PRIMARY KEY,
        tenantId VARCHAR(64) NOT NULL,
        companyId VARCHAR(64) NULL,
        phoneNumber VARCHAR(64) NULL,
        action VARCHAR(32) NOT NULL,
        consentSource VARCHAR(64) NOT NULL,
        disclosureVersion VARCHAR(32) NOT NULL DEFAULT 'v1.0',
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        INDEX idx_sms_consent_tenantId (tenantId),
        INDEX idx_sms_consent_companyId (companyId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
        ensured = true;
    }
    catch (err) {
        console.warn('[SMS Consent Bootstrap] Warning:', err?.message || err);
    }
}
async function recordSmsConsent(params) {
    await ensureSmsConsentTables();
    const { tenantId, companyId = null, phoneNumber = null, optedIn, consentSource, disclosureVersion = exports.SMS_DISCLOSURE_VERSION, } = params;
    if (process.env.WL_NOTICE_CONFIRMATIONS_ENABLED === 'true') {
        const { record } = require('../../ops/wl-notice-confirmation.cjs');
        const { smsService } = require('../services/sms.service.js');
        let verify;
        if (params.origin === 'app_tenant_profile' && params.residentActor) {
            const { makeVerifier } = require('../../ops/wl-notice-verifier.cjs');
            const { isPropertySessionActive } = require('../services/communicationsSessions.js');
            verify = makeVerifier({ prisma: database_1.default, isPropertySessionActive, user: params.residentActor });
        }
        return record(database_1.default, { tenantId, companyId, phoneNumber, optedIn, consentSource,
            disclosureVersion, origin: params.origin }, smsService.sendSms.bind(smsService), verify);
    }
    const id = `sms-${crypto_1.default.randomUUID()}`;
    const action = optedIn ? 'OPT_IN' : 'OPT_OUT';
    const optInVal = optedIn ? 1 : 0;
    await database_1.default.$executeRawUnsafe(`UPDATE tenants SET smsOptIn = ? WHERE id = ?`, optInVal, tenantId);
    await database_1.default.$executeRawUnsafe(`INSERT INTO sms_consent_logs (id, tenantId, companyId, phoneNumber, action, consentSource, disclosureVersion, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, tenantId, companyId || null, phoneNumber || null, action, consentSource || 'unknown', disclosureVersion, new Date());
}
async function hasActiveSmsConsent(tenantId) {
    if (!tenantId || tenantId === 'default')
        return false;
    await ensureSmsConsentTables();
    try {
        const rows = (await database_1.default.$queryRawUnsafe(`SELECT smsOptIn FROM tenants WHERE id = ? LIMIT 1`, tenantId));
        if (!rows || rows.length === 0)
            return false;
        const val = rows[0].smsOptIn;
        return val === 1 || val === true || val === '1';
    }
    catch (err) {
        console.warn('[SMS Consent Check] Failed checking smsOptIn:', err?.message || err);
        return false;
    }
}
async function getSmsConsentStatus(tenantId) {
    await ensureSmsConsentTables();
    const [tenantRows, historyRows] = await Promise.all([
        database_1.default.$queryRawUnsafe(`SELECT id, phone, smsOptIn FROM tenants WHERE id = ? LIMIT 1`, tenantId),
        database_1.default.$queryRawUnsafe(`SELECT id, phoneNumber, action, consentSource, disclosureVersion, createdAt
       FROM sms_consent_logs
       WHERE tenantId = ?
       ORDER BY createdAt DESC
       LIMIT 20`, tenantId),
    ]);
    const tenant = tenantRows?.[0] || null;
    const smsOptIn = Boolean(tenant && (tenant.smsOptIn === 1 || tenant.smsOptIn === true || tenant.smsOptIn === '1'));
    const latest = historyRows?.[0] || null;
    return {
        smsOptIn,
        phoneNumber: tenant?.phone || latest?.phoneNumber || null,
        lastAction: latest?.action || null,
        consentSource: latest?.consentSource || null,
        disclosureVersion: latest?.disclosureVersion || exports.SMS_DISCLOSURE_VERSION,
        lastUpdatedAt: latest?.createdAt || null,
        privacyPolicyUrl: exports.SMS_PRIVACY_POLICY_URL,
        smsTermsUrl: exports.SMS_TERMS_URL,
        history: historyRows || [],
    };
}
