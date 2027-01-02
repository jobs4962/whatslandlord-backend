"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const messagePush_1 = require("../services/messagePush");
const router = (0, express_1.Router)();
router.post('/devices', messagePush_1.deviceEndpoint);
router.delete('/devices', messagePush_1.deviceEndpoint);
exports.default = router;
