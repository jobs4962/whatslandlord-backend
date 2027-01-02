import type { Server } from 'socket.io';
import { verifyAccessToken } from '../utils/jwt.js';
import { chatService } from './chat.service.js';
import { publishTenantEvent } from './messagePush';
import prisma from '../config/database.js';

// Shared by the server and the loopback integration fixture. No listener or cron on import.
export function attachChatSockets(io: Server) {
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace('Bearer ', '');
    if (!token) {
      return next(new Error('Authentication token missing'));
    }
    try {
      const payload = verifyAccessToken(token);
      socket.data.user = payload;
      next();
    } catch (err: any) {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    if (!user) return;

    const companyRoom = user.companyId ? `company:${user.companyId}` : null;
    const userRoom = user.userId ? `user:${user.userId}` : null;

    if (companyRoom) socket.join(companyRoom);
    if (userRoom) socket.join(userRoom);

    socket.on('join:conversation', async (conversationId: string) => {
      try {
        if (typeof conversationId !== 'string' || !conversationId || user.roleName === 'Tenant') return;
        const thread = await prisma.conversation.findFirst({
          where: { id: conversationId, companyId: user.companyId, status: 'ACTIVE' },
          select: { companyId: true, participantType: true, ownerId: true, staffId: true }
        });
        if (!user.companyId || !thread || thread.companyId !== user.companyId || thread.participantType === 'TENANT') return;
        const actor = await chatService.resolveUserEntity(user);
        if (actor.role === 'MANAGER' ||
            (thread.participantType === 'OWNER' && actor.role === 'OWNER' && thread.ownerId === actor.entityId) ||
            (thread.participantType === 'STAFF' && actor.role === 'STAFF' && thread.staffId === actor.entityId))
          await socket.join(`conversation:${conversationId}`);
      } catch { /* No membership on an unavailable lookup. */ }
    });

    socket.on('leave:conversation', (conversationId: string) => {
      socket.leave(`conversation:${conversationId}`);
    });

    socket.on('message:send', async (data: { conversationId: string; body: string }) => {
      try {
        const savedMsg = await chatService.sendMessage(data.conversationId, data.body, user);
        if (!await publishTenantEvent(io, user.companyId, savedMsg.conversationId, savedMsg)) {
          io.to(`conversation:${data.conversationId}`).emit('message:new', savedMsg);
          if (companyRoom) {
            io.to(companyRoom).emit('conversation:updated', {
              conversationId: data.conversationId,
              lastMessage: savedMsg.body,
              lastMessageAt: savedMsg.createdAt,
              senderId: savedMsg.senderId,
            });
          }
        }
        socket.emit('message:status', {
          messageId: savedMsg.id,
          status: 'DELIVERED',
        });
      } catch (err: any) {
        socket.emit('message:error', { error: 'Message unavailable' });
      }
    });

    socket.on('message:read', async (data: { conversationId: string }) => {
      try {
        await chatService.markAsRead(data.conversationId, user);
        if (!await publishTenantEvent(io, user.companyId, data.conversationId)) {
          io.to(`conversation:${data.conversationId}`).emit('message:read_receipt', {
            conversationId: data.conversationId,
          });
        }
      } catch (err: any) {
        socket.emit('message:error', { error: 'Read receipt unavailable' });
      }
    });
  });
}
