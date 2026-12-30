"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.directSmsController = exports.DirectSmsController = void 0;
const apiResponse_1 = require("../utils/apiResponse");
const directSmsHelper_1 = require("../utils/directSmsHelper");
class DirectSmsController {
    async getThread(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const tenantId = String(req.params.tenantId || '').trim();
            if (!companyId) {
                return res.status(403).json({ success: false, message: 'Company context missing.' });
            }
            if (!tenantId) {
                return res.status(400).json({ success: false, message: 'Tenant ID is required.' });
            }
            const thread = await (0, directSmsHelper_1.getTenantDirectSmsThread)(companyId, tenantId);
            if (!thread) {
                return res.status(404).json({ success: false, message: 'Tenant not found.' });
            }
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 200, data: thread });
        }
        catch (error) {
            next(error);
        }
    }
    async send(req, res, next) {
        try {
            const companyId = req.user?.companyId;
            const userId = req.user?.userId;
            const tenantId = String(req.params.tenantId || '').trim();
            const body = String(req.body?.body || req.body?.message || '');
            if (!companyId) {
                return res.status(403).json({ success: false, message: 'Company context missing.' });
            }
            const result = await (0, directSmsHelper_1.sendDirectTenantSms)({
                companyId,
                tenantId,
                body,
                sentByUserId: userId,
            });
            if (!result.ok) {
                return res.status(result.statusCode).json({
                    success: false,
                    message: result.error,
                    data: result.message || null,
                });
            }
            return (0, apiResponse_1.sendSuccess)({ res, statusCode: 201, data: result.message });
        }
        catch (error) {
            next(error);
        }
    }
    async inboundWebhook(req, res) {
        try {
            await (0, directSmsHelper_1.recordInboundDirectSms)({
                from: req.body?.From,
                body: req.body?.Body,
                messageSid: req.body?.MessageSid || req.body?.SmsSid,
            });
        }
        catch (err) {
            console.error('[Direct SMS Inbound Webhook] Error:', err?.message || err);
        }
        res.set('Content-Type', 'text/xml');
        return res.status(200).send('<Response></Response>');
    }
    async statusWebhook(req, res) {
        try {
            await (0, directSmsHelper_1.updateDirectSmsStatus)({
                messageSid: req.body?.MessageSid || req.body?.SmsSid,
                status: req.body?.MessageStatus || req.body?.SmsStatus,
                errorCode: req.body?.ErrorCode,
                errorMessage: req.body?.ErrorMessage,
            });
        }
        catch (err) {
            console.error('[Direct SMS Status Webhook] Error:', err?.message || err);
        }
        return res.status(200).send('OK');
    }
}
exports.DirectSmsController = DirectSmsController;
exports.directSmsController = new DirectSmsController();
