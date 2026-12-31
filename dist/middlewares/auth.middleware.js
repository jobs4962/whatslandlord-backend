"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.authMiddleware = authMiddleware;
const communicationsSessions_js_1 = require("../services/communicationsSessions.js");
const jwt_js_1 = require("../utils/jwt.js");
const appError_js_1 = require("../utils/appError.js");
const tenantContext_js_1 = require("../utils/tenantContext.js");
const database_js_1 = __importDefault(require("../config/database.js"));
const auth_service_js_1 = require("../services/auth.service.js");
const isSubscriptionBypassRoute = (req) => {
    const rawPath = String(req.originalUrl || req.url || '').split('?')[0].toLowerCase();
    const normalizedPath = rawPath.replace(/^\/api\/v\d+/, '');
    const method = String(req.method || 'GET').toUpperCase();
    if (normalizedPath === '/auth/session-status')
        return true;
    if (normalizedPath === '/auth/plans' || normalizedPath === '/auth/hosted-return')
        return true;
    if (normalizedPath === '/portal/superadmin/billing' || normalizedPath === '/superadmin/billing')
        return true;
    if (normalizedPath === '/superadmin/plans' && method === 'GET')
        return true;
    if (normalizedPath.startsWith('/superadmin/upgrade/'))
        return true;
    if (normalizedPath === '/superadmin/process-payment')
        return true;
    return false;
};
async function authMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;
    let payload;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return next(new appError_js_1.AppError('Authentication credentials (Bearer token) are missing or invalid.', 401, 'UNAUTHORIZED'));
    }
    const token = authHeader.split(' ')[1];
    try {
        payload = (0, jwt_js_1.verifyAccessToken)(token);
        req.user = payload;
    }
    catch (error) {
        return next(new appError_js_1.AppError(error.message || 'Authentication token is invalid or expired.', 401, 'UNAUTHORIZED'));
    }
    try {
        // A revoked durable login must not continue on non-communications endpoints.
        if (payload.sid !== undefined && !await (0, communicationsSessions_js_1.isPropertySessionActive)((0, communicationsSessions_js_1.identity)(payload), payload.roleName)) {
            return next(new appError_js_1.AppError('Session unavailable', 403, 'SESSION_REVOKED'));
        }
        const userRole = payload.roleName;
        // Enforce company subscription lock at API layer (prevents outdated/unpatched clients from bypassing trial/plan expiry)
        if (payload.companyId && userRole !== 'Super Admin' && !isSubscriptionBypassRoute(req)) {
            const company = await database_js_1.default.company.findUnique({
                where: { id: payload.companyId },
                select: {
                    status: true,
                    planName: true,
                    planType: true,
                    maxProperties: true,
                    maxUnits: true,
                    trialEndsAt: true,
                    planEndsAt: true,
                    graceEndsAt: true,
                },
            });
            if (company) {
                if (company.status !== 'Active') {
                    return next(new appError_js_1.AppError('Your company account is suspended. Please contact support.', 403, 'COMPANY_SUSPENDED'));
                }
                const subState = (0, auth_service_js_1.computeCompanySubscriptionState)(company);
                if (subState.isAccessBlocked) {
                    const msg = subState.isTrialExpired
                        ? 'Your free trial has expired. Please upgrade to a paid plan to continue.'
                        : 'Your company subscription has expired. Please renew your plan to continue.';
                    return next(new appError_js_1.AppError(msg, 403, 'COMPANY_SUBSCRIPTION_EXPIRED'));
                }
            }
        }
        let tenantId;
        let ownerId;
        let staffId;
        if (userRole === 'Tenant') {
            const tenant = await database_js_1.default.tenant.findFirst({ where: { email: payload.email, companyId: payload.companyId }, select: { id: true } });
            tenantId = tenant?.id;
        }
        else if (userRole === 'Owner') {
            const owner = await database_js_1.default.owner.findFirst({ where: { email: payload.email } });
            ownerId = owner?.id;
        }
        else if (userRole === 'Maintenance Staff') {
            const staff = await database_js_1.default.staffProfile.findFirst({ where: { email: payload.email } });
            const vendor = staff ? null : await database_js_1.default.vendor.findFirst({ where: { email: payload.email } });
            staffId = staff?.id || vendor?.id;
        }
        tenantContext_js_1.tenantContext.run({
            userId: payload.userId,
            userName: payload.email,
            companyId: payload.companyId || '',
            role: payload.roleName || '',
            tenantId,
            ownerId,
            staffId
        }, () => {
            next();
        });
    }
    catch (error) {
        return next(error);
    }
}
