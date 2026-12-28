"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.io = void 0;
const app_1 = __importDefault(require("./app"));
const http_1 = __importDefault(require("http"));
const socket_io_1 = require("socket.io");
const jwt_js_1 = require("./utils/jwt.js");
const chat_service_js_1 = require("./services/chat.service.js");
const env_1 = require("./config/env");
const logger_1 = require("./config/logger");
const database_1 = __importDefault(require("./config/database"));
const node_cron_1 = __importDefault(require("node-cron"));
const companyHelper_js_1 = require("./utils/companyHelper.js");
const billingAutomation_service_1 = require("./services/billingAutomation.service");
const tier4Billing_service_1 = require("./services/tier4Billing.service");
const invoiceReconciliation_service_1 = require("./services/invoiceReconciliation.service");
const smsConsentHelper_1 = require("./utils/smsConsentHelper");
/**
 * Lets rent_payments.paymentMethod accept 'CashApp'. The new value is appended to whatever
 * the column already allows, so no existing value or row is changed. Runs once, then skips.
 */
async function ensureCashAppPaymentMethod() {
    try {
        const rows = await database_1.default.$queryRawUnsafe(`SELECT CAST(COLUMN_TYPE AS CHAR) AS columnType FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rent_payments' AND COLUMN_NAME = 'paymentMethod'`);
        const columnType = String(rows?.[0]?.columnType || '');
        if (!/^enum\(.+\)$/i.test(columnType) || columnType.includes("'CashApp'"))
            return;
        const newType = `${columnType.slice(0, -1)},'CashApp')`;
        await database_1.default.$executeRawUnsafe(`ALTER TABLE rent_payments MODIFY COLUMN paymentMethod ${newType} NOT NULL DEFAULT 'ACH'`);
        logger_1.logger.info('✅ Cash App payment method enabled in database.');
    }
    catch (e) {
        logger_1.logger.warn(`Cash App payment method DDL warning: ${e.message}`);
    }
}
async function bootstrapDb() {
    try {
        logger_1.logger.info('⚙️ Bootstrapping database schema with new columns...');
        await ensureCashAppPaymentMethod();
        const ownerCols = [
            'ALTER TABLE owner_documents ADD COLUMN ownerId VARCHAR(191) NULL;',
            'ALTER TABLE owner_documents ADD COLUMN propertyId VARCHAR(191) NULL;',
            'ALTER TABLE owner_documents ADD COLUMN companyId VARCHAR(191) NULL;'
        ];
        for (const sql of ownerCols) {
            await database_1.default.$executeRawUnsafe(sql).catch((e) => {
                // Ignore duplicate column error (1060) or already existing column warnings
                if (!e.message.includes('1060') && !e.message.includes('Duplicate column')) {
                    logger_1.logger.warn(`DDL execution warning: ${e.message}`);
                }
            });
        }
        const tenantCols = [
            'ALTER TABLE tenant_documents ADD COLUMN tenantId VARCHAR(191) NULL;',
            'ALTER TABLE tenant_documents ADD COLUMN propertyId VARCHAR(191) NULL;',
            'ALTER TABLE tenant_documents ADD COLUMN buildingId VARCHAR(191) NULL;',
            'ALTER TABLE tenant_documents ADD COLUMN unitId VARCHAR(191) NULL;',
            'ALTER TABLE tenant_documents ADD COLUMN companyId VARCHAR(191) NULL;'
        ];
        for (const sql of tenantCols) {
            await database_1.default.$executeRawUnsafe(sql).catch((e) => {
                if (!e.message.includes('1060') && !e.message.includes('Duplicate column')) {
                    logger_1.logger.warn(`DDL execution warning: ${e.message}`);
                }
            });
        }
        const tenantTableCols = [
            'ALTER TABLE tenants ADD COLUMN gender VARCHAR(191) NULL;',
            'ALTER TABLE tenants ADD COLUMN previousBalance DOUBLE NULL DEFAULT 0;',
            'ALTER TABLE tenants ADD COLUMN openingBalance DOUBLE NULL DEFAULT 0;'
        ];
        for (const sql of tenantTableCols) {
            await database_1.default.$executeRawUnsafe(sql).catch((e) => {
                if (!e.message.includes('1060') && !e.message.includes('Duplicate column')) {
                    logger_1.logger.warn(`DDL execution warning: ${e.message}`);
                }
            });
        }
        const companyTableCols = [
            'ALTER TABLE companies ADD COLUMN address VARCHAR(500) NULL;',
            'ALTER TABLE companies ADD COLUMN overageAnchorDate DATETIME(3) NULL;',
            'ALTER TABLE saas_plans ADD COLUMN yearlyPrice DOUBLE NULL;',
            'ALTER TABLE saas_plans ADD COLUMN overagePricePerUnit DOUBLE NULL;'
        ];
        for (const sql of companyTableCols) {
            await database_1.default.$executeRawUnsafe(sql).catch((e) => {
                if (!e.message.includes('1060') && !e.message.includes('Duplicate column')) {
                    logger_1.logger.warn(`DDL execution warning: ${e.message}`);
                }
            });
        }
        // Ensure restore_bin table exists
        await database_1.default.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS restore_bin (
        id VARCHAR(191) PRIMARY KEY,
        entityType VARCHAR(100) NOT NULL,
        entityId VARCHAR(191) NOT NULL,
        title VARCHAR(255) NOT NULL,
        subtitle VARCHAR(255) NULL,
        data LONGTEXT NOT NULL,
        deletedBy VARCHAR(191) NULL,
        companyId VARCHAR(191) NULL,
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        deletedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        INDEX idx_rb_company (companyId),
        INDEX idx_rb_entity (entityType, entityId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `).catch((e) => {
            logger_1.logger.warn(`restore_bin table init warning: ${e.message}`);
        });
        // Ensure saas_payment_logs table exists for recording Pass/Fail/Cancelled SaaS payment history
        await database_1.default.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS saas_payment_logs (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        companyId VARCHAR(191) NULL,
        companyName VARCHAR(255) NULL,
        contactName VARCHAR(255) NULL,
        email VARCHAR(255) NOT NULL,
        phone VARCHAR(100) NULL,
        address VARCHAR(500) NULL,
        planName VARCHAR(191) NOT NULL,
        planType VARCHAR(50) NOT NULL DEFAULT 'MONTHLY',
        amount DOUBLE NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'INITIATED',
        transactionId VARCHAR(191) NULL,
        authCode VARCHAR(191) NULL,
        failureReason TEXT NULL,
        environment VARCHAR(50) NOT NULL DEFAULT 'sandbox',
        paymentMethod VARCHAR(100) NOT NULL DEFAULT 'Authorize.Net',
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        INDEX idx_spl_email (email),
        INDEX idx_spl_company (companyId),
        INDEX idx_spl_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `).catch((e) => {
            logger_1.logger.warn(`saas_payment_logs table init warning: ${e.message}`);
        });
        // Ensure conversations and chat_messages tables exist
        await database_1.default.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS conversations (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        companyId VARCHAR(191) NOT NULL,
        participantType VARCHAR(191) NOT NULL,
        tenantId VARCHAR(191) NULL,
        ownerId VARCHAR(191) NULL,
        staffId VARCHAR(191) NULL,
        lastMessageAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        status VARCHAR(191) NOT NULL DEFAULT 'ACTIVE',
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `).catch((e) => {
            logger_1.logger.warn(`conversations table init warning: ${e.message}`);
        });
        await database_1.default.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id VARCHAR(191) NOT NULL PRIMARY KEY,
        companyId VARCHAR(191) NOT NULL,
        conversationId VARCHAR(191) NOT NULL,
        senderRole VARCHAR(191) NOT NULL,
        senderId VARCHAR(191) NOT NULL,
        recipientRole VARCHAR(191) NOT NULL,
        recipientId VARCHAR(191) NOT NULL,
        body TEXT NOT NULL,
        status VARCHAR(191) NOT NULL DEFAULT 'SENT',
        createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        readAt DATETIME(3) NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `).catch((e) => {
            logger_1.logger.warn(`chat_messages table init warning: ${e.message}`);
        });
        // Clean up unwanted seeded mock Chart of Accounts from database
        const mockCoA = await database_1.default.coAAccount.findMany({
            where: {
                accountName: {
                    in: [
                        'Operating Checking Account',
                        'Security Deposit Escrow Account',
                        'Accounts Payable (AP)',
                        'Tenant Security Deposit Liability',
                        "Owner's Equity Capital",
                        'Rental Revenue Income',
                        'Maintenance & Repair Expense',
                    ],
                },
            },
        });
        if (mockCoA.length > 0) {
            const mockIds = mockCoA.map((a) => a.id);
            await database_1.default.journalEntryLine.deleteMany({ where: { accountId: { in: mockIds } } });
            await database_1.default.coAAccount.deleteMany({ where: { id: { in: mockIds } } });
            logger_1.logger.info(`🧹 Cleaned up ${mockCoA.length} seeded mock Chart of Accounts from database.`);
        }
        const existingRohit = await database_1.default.owner.findFirst({ where: { email: 'rohit@example.com' } });
        if (!existingRohit) {
            const firstCompany = await database_1.default.company.findFirst();
            await database_1.default.owner.create({
                data: {
                    id: '584ff4e1-7950-4d89-9884-2a62372fbfb0',
                    name: 'rohit',
                    email: 'rohit@example.com',
                    phone: '1223345343',
                    payoutMethod: 'Check',
                    companyId: firstCompany?.id || null,
                },
            }).catch(() => { });
            logger_1.logger.info('✅ Restored owner rohit into database.');
        }
        // Note: Automatic startup hard-deletes for orphaned leases, move_outs, move_ins, and rent_payments are disabled
        // to prevent accidental silent data loss on restart.
        await (0, invoiceReconciliation_service_1.ensurePaymentAllocationsTable)();
        await (0, smsConsentHelper_1.ensureSmsConsentTables)();
        logger_1.logger.info('✅ Database schema bootstrap completed.');
    }
    catch (error) {
        logger_1.logger.error(error, '❌ Failed to bootstrap database schema:');
    }
}
// Connect and verify database connection
database_1.default.$connect()
    .then(async () => {
    logger_1.logger.info('🔌 MySQL Database connected successfully via Prisma Client!');
    await bootstrapDb();
    await (0, companyHelper_js_1.autoHealMissingCompanyIds)();
    // Background auto-billing scheduled via daily cron (America/New_York)
    // Schedule daily cron job at 00:05 AM US Eastern Time (America/New_York)
    node_cron_1.default.schedule('5 0 * * *', () => {
        logger_1.logger.info('⏰ Running daily midnight billing cron (America/New_York)...');
        (0, billingAutomation_service_1.generateAutoInvoices)().catch(e => logger_1.logger.error(e, 'Cron auto-invoices error'));
        (0, billingAutomation_service_1.generateAutoLateFees)().catch(e => logger_1.logger.error(e, 'Cron auto-late-fees error'));
        (0, tier4Billing_service_1.processTier4SaaSBilling)()
            .then(r => logger_1.logger.info(`💳 Tier 4 SaaS billing cron checked ${r.processed} companies, created ${r.created} cycle invoices.`))
            .catch(e => logger_1.logger.error(e, 'Cron Tier 4 SaaS billing error'));
    }, {
        timezone: 'America/New_York'
    });
})
    .catch((error) => {
    logger_1.logger.error(error, '❌ Failed to connect to the MySQL database:');
});
const httpServer = http_1.default.createServer(app_1.default);
exports.io = new socket_io_1.Server(httpServer, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST'],
        credentials: true,
    },
});
app_1.default.set('io', exports.io);
exports.io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace('Bearer ', '');
    if (!token) {
        return next(new Error('Authentication token missing'));
    }
    try {
        const payload = (0, jwt_js_1.verifyAccessToken)(token);
        socket.data.user = payload;
        next();
    }
    catch (err) {
        next(new Error('Invalid token'));
    }
});
exports.io.on('connection', (socket) => {
    const user = socket.data.user;
    if (!user)
        return;
    const companyRoom = user.companyId ? `company:${user.companyId}` : null;
    const userRoom = user.userId ? `user:${user.userId}` : null;
    if (companyRoom)
        socket.join(companyRoom);
    if (userRoom)
        socket.join(userRoom);
    socket.on('join:conversation', (conversationId) => {
        socket.join(`conversation:${conversationId}`);
    });
    socket.on('leave:conversation', (conversationId) => {
        socket.leave(`conversation:${conversationId}`);
    });
    socket.on('message:send', async (data) => {
        try {
            const savedMsg = await chat_service_js_1.chatService.sendMessage(data.conversationId, data.body, user);
            exports.io.to(`conversation:${data.conversationId}`).emit('message:new', savedMsg);
            if (companyRoom) {
                exports.io.to(companyRoom).emit('conversation:updated', {
                    conversationId: data.conversationId,
                    lastMessage: savedMsg.body,
                    lastMessageAt: savedMsg.createdAt,
                    senderId: savedMsg.senderId,
                });
            }
            socket.emit('message:status', {
                messageId: savedMsg.id,
                status: 'DELIVERED',
            });
        }
        catch (err) {
            socket.emit('message:error', { error: err.message });
        }
    });
    socket.on('message:read', async (data) => {
        try {
            await chat_service_js_1.chatService.markAsRead(data.conversationId, user);
            exports.io.to(`conversation:${data.conversationId}`).emit('message:read_receipt', {
                conversationId: data.conversationId,
            });
        }
        catch (err) {
            // ignore
        }
    });
});
const server = httpServer.listen(env_1.env.PORT, () => {
    logger_1.logger.info(`🚀 WhatsLandlord ERP Backend Server running on http://localhost:${env_1.env.PORT}${env_1.env.API_PREFIX}`);
    logger_1.logger.info(`Environment: ${env_1.env.NODE_ENV}`);
});
server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
        logger_1.logger.error(`❌ Port ${env_1.env.PORT} is already in use by another process.`);
        process.exit(1);
    }
    else {
        logger_1.logger.error(error, 'Server error:');
    }
});
process.on('unhandledRejection', (reason) => {
    logger_1.logger.error(reason, 'Unhandled Rejection caught:');
});
process.on('uncaughtException', (error) => {
    logger_1.logger.error(error, 'Uncaught Exception caught:');
    process.exit(1);
});
