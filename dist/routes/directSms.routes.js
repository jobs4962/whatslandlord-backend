"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
// Retire only the parallel tenant sender and its unscoped thread surface.
// The signed carrier callbacks and account notifications use their own paths.
const router = (0, express_1.Router)();
router.all(['/:tenantId', '/:tenantId/send'], (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(410).json({ code: 'USE_ASSIGNED_SMS' });
});
exports.default = router;
