/**
 * BotManager — manages one BotInstance per SaaS user.
 * Instances are created on demand (first connection attempt)
 * and kept alive in memory while the process runs.
 */
const BotInstance = require("./botInstance");

class BotManager {
    constructor() {
        /** @type {Map<string, BotInstance>} */
        this.instances = new Map();
        /** @type {Map<string, Promise>} */
        this.starting = new Map();
    }

    /**
     * Get an existing instance or create a new one for userId.
     */
    get(userId) {
        if (!this.instances.has(userId)) {
            this.instances.set(userId, new BotInstance(userId));
        }
        return this.instances.get(userId);
    }

    /**
     * Start the bot for a user (idempotent — safe to call multiple times).
     */
    async start(userId) {
        const instance = this.get(userId);
        const inFlight = this.starting.get(userId);
        if (inFlight) {
            await inFlight;
            return instance;
        }
        if (instance.status === "offline" && !instance.isReconnecting) {
            const startPromise = instance.start().finally(() => this.starting.delete(userId));
            this.starting.set(userId, startPromise);
            await startPromise;
        }
        return instance;
    }

    async restorePersisted() {
        const tokenRegistry = require("./tokenRegistry");
        const configuredMongoUri = process.env.MONGO_URL || process.env.MONGODB_URI || process.env.MONGO_PUBLIC_URL;
        if (configuredMongoUri) {
            const { initDb, isOnline } = require("../firebox/db");
            await initDb();
            if (!isOnline()) {
                throw new Error("MongoDB is configured but unavailable; refusing to restore from the empty local token file.");
            }
            console.log(`[RESTORE] Reading persistent bot registry from MongoDB database ${process.env.MONGODB_DATABASE || "the database selected by MONGO_URL/MONGODB_URI"}.`);
        }
        let botIds = [];
        for (let attempt = 1; attempt <= 6; attempt++) {
            botIds = await tokenRegistry.listActiveBotIds();
            if (!botIds.length && configuredMongoUri) {
                const { listDatabaseAuthBotIds } = require("../firebox/dbAuth");
                const authBotIds = await listDatabaseAuthBotIds();
                if (authBotIds.length) {
                    botIds = authBotIds;
                    console.warn(`[RESTORE] Token registry returned 0 bots; discovered ${authBotIds.length} persisted Baileys auth namespace(s).`);
                }
            }
            if (botIds.length || attempt === 6) break;
            const delay = attempt * 5000;
            console.warn(`⏳ No persisted bots found yet; retrying restore in ${delay / 1000}s (attempt ${attempt}/6).`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
        console.log(`🔁 Persistent bot restore found ${botIds.length} active bot(s).`);
        for (const botId of botIds) {
            try {
                await this.start(botId);
                console.log(`[${botId}] Persistent bot restore started.`);
            } catch (error) {
                console.error(`[${botId}] Persistent bot restore failed:`, error.message);
            }
        }
    }

    /**
     * Stop and remove the bot instance for a user.
     */
    stop(userId) {
        const instance = this.instances.get(userId);
        if (instance) {
            instance.stop();
            this.instances.delete(userId);
        }
    }

    /** Remove runtime and persistent auth state before a new pairing flow. */
    async resetForPairing(userId) {
        this.stop(userId);
        // Baileys closes its WebSocket asynchronously. Give WhatsApp time to
        // observe the old device disconnect before opening the replacement.
        await new Promise(resolve => setTimeout(resolve, 2000));
        const { clearDatabaseAuthState } = require("../firebox/dbAuth");
        await clearDatabaseAuthState(`saas_${userId}`);
    }

    /**
     * Get the status summary for a user's bot.
     */
    getStatus(userId) {
        const instance = this.instances.get(userId);
        if (!instance) return { status: "offline", latestQr: null, myJid: null };
        return {
            status: instance.status,
            latestQr: instance.latestQr,
            myJid: instance.myJid,
        };
    }

    /**
     * Check if a user has an active bot instance.
     */
    has(userId) {
        return this.instances.has(userId);
    }

    /**
     * Return all running instances.
     */
    all() {
        return Array.from(this.instances.entries()).map(([userId, inst]) => ({
            userId,
            status: inst.status,
            myJid: inst.myJid,
        }));
    }
}

// Singleton
module.exports = new BotManager();
