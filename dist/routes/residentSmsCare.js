"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.residentSmsCare = residentSmsCare;
const communicationsSessions_1 = require("../services/communicationsSessions");
const database_1 = __importDefault(require("../config/database"));
// Called only after authMiddleware on POST /portal/tenant/sms-care.
async function residentSmsCare(req, res) {
    res.set('Cache-Control', 'no-store');
    const hold = () => res.status(503).json({ error: 'CONSENT_UNAVAILABLE' });
    if (!(0, communicationsSessions_1.durableSessions)() || process.env.WL_RESIDENT_SMS_CARE !== 'enabled')
        return hold();
    if (req.headersDistinct.authorization?.length !== 1 || !/^Bearer [^\s,]+$/.test(req.headers.authorization || ''))
        return res.status(401).json({ error: 'DENIED' });
    if (!req.is('application/json') || Object.keys(req.query || {}).length || !req.body ||
        Buffer.byteLength(JSON.stringify(req.body)) > 2048)
        return res.status(400).json({ error: 'INVALID' });
    try {
        const { residentRelay } = require('../../ops/wl-sms-contacts.cjs');
        const request = residentRelay({ prisma: database_1.default, isPropertySessionActive: communicationsSessions_1.isPropertySessionActive });
        const r = await request(req.user, req.body);
        return res.status(r.status).json(r.body);
    }
    catch {
        return hold();
    }
}
