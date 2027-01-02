"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.chatController = exports.ChatController = void 0;
const messagePush_1 = require("../services/messagePush");
const database_js_1 = __importDefault(require("../config/database.js"));
const apiResponse_js_1 = require("../utils/apiResponse.js");
const chat_service_js_1 = require("../services/chat.service.js");
const appError_js_1 = require("../utils/appError.js");
class ChatController {
    async getConversations(req, res, next) {
        try {
            if (!req.user)
                throw new appError_js_1.AppError('Unauthorized', 401);
            const data = await chat_service_js_1.chatService.getConversations(req.user);
            return (0, apiResponse_js_1.sendSuccess)({ res, data });
        }
        catch (err) {
            next(err);
        }
    }
    async getOrCreateConversation(req, res, next) {
        try {
            if (!req.user || !req.user.companyId)
                throw new appError_js_1.AppError('Unauthorized', 401);
            const { participantType, participantId } = req.body;
            if (!participantType || !participantId) {
                throw new appError_js_1.AppError('participantType and participantId are required.', 400);
            }
            if (participantType === 'TENANT') {
                await (0, messagePush_1.assertTenantSession)(database_js_1.default, req.user, participantId);
            }
            else if (req.user.roleName === 'Tenant' || !['STAFF', 'OWNER'].includes(participantType)) {
                throw new appError_js_1.AppError('Conversation unavailable.', 403, 'FORBIDDEN');
            }
            const data = await chat_service_js_1.chatService.getOrCreateConversation(req.user.companyId, participantType, participantId);
            return (0, apiResponse_js_1.sendSuccess)({ res, data });
        }
        catch (err) {
            next(err);
        }
    }
    async getMessages(req, res, next) {
        try {
            if (!req.user)
                throw new appError_js_1.AppError('Unauthorized', 401);
            const conversationId = req.params.conversationId;
            const data = await chat_service_js_1.chatService.getMessages(conversationId, req.user);
            return (0, apiResponse_js_1.sendSuccess)({ res, data });
        }
        catch (err) {
            next(err);
        }
    }
    async sendMessage(req, res, next) {
        try {
            if (!req.user)
                throw new appError_js_1.AppError('Unauthorized', 401);
            const conversationId = req.params.conversationId;
            const { body } = req.body;
            const data = await chat_service_js_1.chatService.sendMessage(conversationId, body, req.user);
            // Use the existing room path only for workflows outside tenant push.
            const io = req.app.get('io');
            if (io && !await (0, messagePush_1.publishTenantEvent)(io, req.user.companyId, conversationId, data)) {
                io.to(`conversation:${conversationId}`).emit('message:new', data);
                if (data.recipientId && data.recipientId !== 'OFFICE') {
                    io.to(`user:${data.recipientId}`).emit('message:new', data);
                }
                if (req.user.companyId) {
                    io.to(`company:${req.user.companyId}`).emit('conversation:updated', {
                        conversationId,
                        lastMessage: data.body,
                        lastMessageAt: data.createdAt,
                        senderId: data.senderId,
                    });
                }
            }
            return (0, apiResponse_js_1.sendSuccess)({ res, statusCode: 201, data });
        }
        catch (err) {
            next(err);
        }
    }
    async markAsRead(req, res, next) {
        try {
            if (!req.user)
                throw new appError_js_1.AppError('Unauthorized', 401);
            const conversationId = req.params.conversationId;
            const data = await chat_service_js_1.chatService.markAsRead(conversationId, req.user);
            const io = req.app.get('io');
            if (io && !await (0, messagePush_1.publishTenantEvent)(io, req.user.companyId, conversationId)) {
                io.to(`conversation:${conversationId}`).emit('message:read_receipt', {
                    conversationId,
                });
            }
            return (0, apiResponse_js_1.sendSuccess)({ res, data });
        }
        catch (err) {
            next(err);
        }
    }
    async getContacts(req, res, next) {
        try {
            if (!req.user)
                throw new appError_js_1.AppError('Unauthorized', 401);
            if (req.user.roleName !== 'Property Manager')
                throw new appError_js_1.AppError('Directory unavailable.', 403, 'FORBIDDEN');
            await (0, messagePush_1.assertTenantSession)(database_js_1.default, req.user);
            const data = await chat_service_js_1.chatService.getContactsDirectory(req.user);
            return (0, apiResponse_js_1.sendSuccess)({ res, data });
        }
        catch (err) {
            next(err);
        }
    }
}
exports.ChatController = ChatController;
exports.chatController = new ChatController();
