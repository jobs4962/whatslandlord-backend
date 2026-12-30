import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/apiResponse';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import {
  getTenantDirectSmsThread,
  recordInboundDirectSms,
  sendDirectTenantSms,
  updateDirectSmsStatus,
} from '../utils/directSmsHelper';

export class DirectSmsController {
  async getThread(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const tenantId = String(req.params.tenantId || '').trim();
      if (!companyId) {
        return res.status(403).json({ success: false, message: 'Company context missing.' });
      }
      if (!tenantId) {
        return res.status(400).json({ success: false, message: 'Tenant ID is required.' });
      }

      const thread = await getTenantDirectSmsThread(companyId, tenantId);
      if (!thread) {
        return res.status(404).json({ success: false, message: 'Tenant not found.' });
      }

      return sendSuccess({ res, statusCode: 200, data: thread });
    } catch (error) {
      next(error);
    }
  }

  async send(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      const userId = req.user?.userId;
      const tenantId = String(req.params.tenantId || '').trim();
      const body = String(req.body?.body || req.body?.message || '');

      if (!companyId) {
        return res.status(403).json({ success: false, message: 'Company context missing.' });
      }

      const result = await sendDirectTenantSms({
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

      return sendSuccess({ res, statusCode: 201, data: result.message });
    } catch (error) {
      next(error);
    }
  }

  async inboundWebhook(req: Request, res: Response) {
    try {
      await recordInboundDirectSms({
        from: req.body?.From,
        body: req.body?.Body,
        messageSid: req.body?.MessageSid || req.body?.SmsSid,
      });
    } catch (err: any) {
      console.error('[Direct SMS Inbound Webhook] Error:', err?.message || err);
    }
    res.set('Content-Type', 'text/xml');
    return res.status(200).send('<Response></Response>');
  }

  async statusWebhook(req: Request, res: Response) {
    try {
      await updateDirectSmsStatus({
        messageSid: req.body?.MessageSid || req.body?.SmsSid,
        status: req.body?.MessageStatus || req.body?.SmsStatus,
        errorCode: req.body?.ErrorCode,
        errorMessage: req.body?.ErrorMessage,
      });
    } catch (err: any) {
      console.error('[Direct SMS Status Webhook] Error:', err?.message || err);
    }
    return res.status(200).send('OK');
  }
}

export const directSmsController = new DirectSmsController();
