"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const directSms_controller_1 = require("../controllers/directSms.controller");
const router = (0, express_1.Router)();
router.get('/:tenantId', (req, res, next) => directSms_controller_1.directSmsController.getThread(req, res, next));
router.post('/:tenantId/send', (req, res, next) => directSms_controller_1.directSmsController.send(req, res, next));
exports.default = router;
