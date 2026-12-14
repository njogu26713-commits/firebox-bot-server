/**
 * BotInstance — one WhatsApp connection per SaaS user.
 *
 * Extracts the connectionLogic from index.js and scopes all state
 * (sock, latestQr, myJid, settings, jsonStore) to the instance.
 * Message processing runs inside AsyncLocalStorage.run() so that
 * getSettings() and jsonStore in commands transparently use this
 * user's data without any code changes to command files.
 */

const path = require("path");
const fs = require("fs");
const zlib = require("zlib");

const { DisconnectReason, useMultiFileAuthState, makeCacheableSignalKeyStore, Browsers, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const makeWASocket = require("@whiskeysockets/baileys").default;
const QRCode = require("qrcode");
const NodeCache = require("node-cache");
const P = require("pino");

function withTimeout(promise, timeoutMs, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function extractTimestampSeconds(rawTs) {
    if (!rawTs) return 0;
    let num = rawTs;
    if (typeof num === "object") {
        num = typeof num.toNumber === "function" ? num.toNumber() : (num.low || 0);
    }
    num = Number(num);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return num > 10000000000 ? Math.floor(num / 1000) : Math.floor(num);
}

const { handleMessages, commands } = require("../lib/commandHandler");
const { handleAutomation, handleMessageDelete } = require("../lib/automation");
const botContext = require("../lib/botContext");
const { createUserStore } = require("../firebox/jsonStore");
const SettingsManager = require("./settingsManager");
const { version: botVersion } = require("../config");

class BotInstance {
    constructor(userId, options = {}) {
        this.userId = userId;
        this.sessionDir = path.join(__dirname, `../sessions/${userId}`);
        this.store = createUserStore(userId);
        this.settingsManager = new SettingsManager(this.store);

        // Runtime state
        this.sock = null;
        this.latestQr = null;
        this.myJid = null;
        this.botStartTime = null;
        this.lastActivityAt = null;
        this.status = "offline"; // offline | connecting | online
        this.isReconnecting = false;
        this.stopped = false;
        this.consecutiveFailures = 0;
        this.hasWipedSessionOnStartup = false;

        // Timers
        this.alwaysOnlineInterval = null;
        this.healthCheckInterval = null;
        this.reconnectTimer = null;
        this.postOpenCheckTimer = null;

        // Pairing
        this.pairingCodeResolve = null;
        this.pairingCodeReject = null;
        this.pairingRestartInProgress = false;
        this.pairingCodeRequested = false;
        this.pendingPairingNumber = null;
        this.sessionIdFailed = false;
        this.sessionIdInvalid = false;
        this.sessionInvalidated = false;
        this.restoredFromDatabase = false;

        // Newsletter
        this.newsletterJid = "120363428521307680@newsletter";
        this.newsletterName = "Firebox Bot Updates";

        // User's WhatsApp number (for pairing)
        this.sessionId = options.sessionId || null;
    }

    // ── Context runner ─────────────────────────────────────────────────────────

    _runInContext(fn) {
        const ctx = {
            store: this.store,
            settingsCache: this.settingsManager.get(),
            settingsManager: this.settingsManager,
            myJid: this.myJid,
        };
        return botContext.run(ctx, fn);
    }

    // ── Start ──────────────────────────────────────────────────────────────────

    async start() {
        this.stopped = false;
        this.sessionInvalidated = false;
        if (!fs.existsSync(this.sessionDir)) {
            fs.mkdirSync(this.sessionDir, { recursive: true });
        }
        await this.settingsManager.load();
        await this._connectionLogic().catch(error => {
            console.error(`[${this.userId}] ❌ Initial connection failed:`, error.message);
            this.isReconnecting = false;
            this.status = "offline";
            this._scheduleReconnect(5000);
        });
    }

    // ── Stop ───────────────────────────────────────────────────────────────────

    stop() {
        this.stopped = true;
        this._clearTimers();
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        if (this.postOpenCheckTimer) { clearTimeout(this.postOpenCheckTimer); this.postOpenCheckTimer = null; }
        if (this.sock) {
            try { this.sock.end(new Error("BotInstance stopped")); } catch (_) {}
            this.sock = null;
        }
        this.status = "offline";
        this.latestQr = null;
        this.myJid = null;
    }

    // ── Pairing trigger (called from API route) ────────────────────────────────

    triggerPairingRestart(phone) {
        return new Promise((resolve, reject) => {
            this.pairingCodeResolve = resolve;
            this.pairingCodeReject = reject;

            const timer = setTimeout(() => {
                if (this.pairingCodeResolve === resolve) {
                    this.pairingCodeResolve = null;
                    this.pairingCodeReject = null;
                    reject(new Error("Timed out waiting for pairing code (25s)."));
                }
            }, 25000);
            if (timer.unref) timer.unref();

            this.pendingPairingNumber = phone;
            this.pairingCodeRequested = false;
            this.sessionId = null;
            this.sessionIdFailed = false;

            // Wipe stale session
            try {
                if (fs.existsSync(this.sessionDir)) {
                    fs.readdirSync(this.sessionDir).forEach(f => {
                        try { fs.unlinkSync(path.join(this.sessionDir, f)); } catch (_) {}
                    });
                }
            } catch (_) {}

            this.pairingRestartInProgress = true;

            if (this.sock) {
                const oldSock = this.sock;
                try { oldSock.end(new Error("Pairing restart")); } catch (_) {}
                this.sock = null;
            }

            // A reconnect may already be in progress when the user requests
            // a new pairing code. Do not leave the pairing promise waiting for
            // that reconnect forever; pairing is an explicit restart request.
            this.isReconnecting = false;
            this.status = "offline";

            // The old socket may have emitted `close` before this method was
            // called. Do not rely only on that event to restart pairing.
            setTimeout(() => {
                if (this.pairingRestartInProgress && !this.stopped) {
                    this._connectionLogic().catch(err => {
                        console.error(`[${this.userId}] ❌ Pairing restart connection failed:`, err.message);
                        this.isReconnecting = false;
                        this.status = "offline";
                        if (this.pairingCodeReject) {
                            this.pairingCodeReject(err);
                            this.pairingCodeResolve = null;
                            this.pairingCodeReject = null;
                        }
                    });
                }
            }, 150);
        });
    }

    wipeSession() {
        try {
            if (fs.existsSync(this.sessionDir)) {
                fs.readdirSync(this.sessionDir).forEach(f => {
                    try { fs.unlinkSync(path.join(this.sessionDir, f)); } catch (_) {}
                });
            }
        } catch (e) {
            console.error(`[${this.userId}] wipeSession error:`, e.message);
        }
    }

    getSessionId() {
        const credsPath = path.join(this.sessionDir, "creds.json");
        if (!fs.existsSync(credsPath) || fs.statSync(credsPath).size < 10) return null;
        const creds = fs.readFileSync(credsPath, "utf-8");
        return "FIREBOX~" + Buffer.from(creds).toString("base64");
    }

    waitForSessionState(timeoutMs = 15000) {
        if (this.status === "online") return Promise.resolve("online");
        if (this.sessionInvalidated) return Promise.resolve("invalid");
        return new Promise(resolve => {
            const started = Date.now();
            const check = () => {
                if (this.status === "online") return resolve("online");
                if (this.sessionInvalidated || Date.now() - started >= timeoutMs) return resolve(this.sessionInvalidated ? "invalid" : "timeout");
                setTimeout(check, 250);
            };
            check();
        });
    }

    restoreSessionId(sessionId) {
        const rawId = sessionId.trim();
        const encoded = rawId.includes("~") ? rawId.split("~")[1] : rawId;
        const buffer = Buffer.from(encoded, "base64");

        const decodeBuffer = (buf) => {
            try { return zlib.gunzipSync(buf).toString("utf-8"); } catch (_) {
                try { return zlib.inflateSync(buf).toString("utf-8"); } catch (_) {
                    return buf.toString("utf-8");
                }
            }
        };

        let credsJson = decodeBuffer(buffer);
        if (!credsJson.includes("{") && /^[a-zA-Z0-9+/=]+$/.test(credsJson.trim())) {
            credsJson = decodeBuffer(Buffer.from(credsJson.trim(), "base64"));
        }

        let finalJson = null;
        for (let i = 0; i < credsJson.length; i++) {
            if (credsJson[i] === "{") {
                try {
                    const candidate = credsJson.substring(i, credsJson.lastIndexOf("}") + 1);
                    if (candidate.includes("noiseKey") || candidate.includes("creds")) {
                        JSON.parse(candidate);
                        finalJson = candidate;
                        break;
                    }
                } catch (_) {}
            }
        }

        if (!finalJson) throw new Error("Could not find valid credentials in that Session ID.");

        const parsed = JSON.parse(finalJson);
        const creds = parsed.creds || (parsed.noiseKey ? parsed : null);
        if (!creds) throw new Error("No credentials found inside Session ID.");

        creds.registered = true;
        if (!fs.existsSync(this.sessionDir)) fs.mkdirSync(this.sessionDir, { recursive: true });
        fs.writeFileSync(path.join(this.sessionDir, "creds.json"), JSON.stringify(creds));
    }

    // ── Core connection logic ─────────────────────────────────────────────────

    async _connectionLogic() {
        if (this.stopped) return;
        if (this.isReconnecting) return;
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        this.isReconnecting = true;
        this.status = "connecting";
        this.connectingStartedAt = Date.now();

        // SESSION_ID restore
        if (this.sessionId && !this.sessionIdInvalid) {
            const credsPath = path.join(this.sessionDir, "creds.json");
            const sessionExists = fs.existsSync(credsPath) && fs.statSync(credsPath).size > 10;
            if (!sessionExists) {
                console.log(`[${this.userId}] Restoring session from SESSION_ID...`);
                try {
                    this.restoreSessionId(this.sessionId);
                    console.log(`[${this.userId}] ✅ Session restored.`);
                } catch (e) {
                    console.error(`[${this.userId}] ❌ Session restore failed:`, e.message);
                }
            }
        }

        // Railway replaces containers during redeploys. Keep Baileys creds and
        // signal keys in MongoDB whenever it is available, and retain the
        // multi-file state only as a development/offline fallback.
        let authState;
        let usingDatabaseAuth = false;
        const configuredMongoUri = process.env.MONGO_URL || process.env.MONGODB_URI || process.env.MONGO_PUBLIC_URL;
        if (configuredMongoUri) {
            try {
            const { initDb, isOnline } = require("../firebox/db");
            console.log(`[${this.userId}] Loading auth state from MongoDB...`);
            await withTimeout(initDb(), 15000, "MongoDB connection");
            if (!isOnline()) throw new Error("MongoDB is configured but unavailable; refusing ephemeral local auth fallback");
            const { useDatabaseAuthState } = require("../firebox/dbAuth");
            authState = await withTimeout(
                useDatabaseAuthState(`saas_${this.userId}`),
                30000,
                "MongoDB auth state load"
            );
            usingDatabaseAuth = true;
            console.log(`[${this.userId}] MongoDB auth state loaded from namespace saas_${this.userId}.`);
            } catch (error) {
                console.error(`[${this.userId}] Persistent MongoDB auth unavailable:`, error.message);
                this.isReconnecting = false;
                this.status = "offline";
                if (this.pairingCodeReject) {
                    this.pairingCodeReject(new Error(`Cannot start pairing until persistent MongoDB auth is available: ${error.message}`));
                    this.pairingCodeResolve = null;
                    this.pairingCodeReject = null;
                }
                this._scheduleReconnect(15000);
                return;
            }
        } else {
            console.warn(`[${this.userId}] No MongoDB URI configured; using local auth only (not safe for ephemeral deployments).`);
        }
        // stop() may have been called while database auth was loading. Do not
        // let that in-flight restore create a second socket after a reset.
        if (this.stopped) {
            this.isReconnecting = false;
            return;
        }
        if (!authState) {
            console.log(`[${this.userId}] Falling back to local auth state.`);
            authState = await useMultiFileAuthState(this.sessionDir);
        }
        let { state, saveCreds } = authState;
        this.restoredFromDatabase = usingDatabaseAuth && !!state.creds.registered;

        // Fresh login cleanup
        if (!this.hasWipedSessionOnStartup && !state.creds.registered && !this.sessionId) {
            this.hasWipedSessionOnStartup = true;
            try {
                if (fs.existsSync(this.sessionDir)) {
                    fs.readdirSync(this.sessionDir).forEach(file => {
                        try { fs.unlinkSync(path.join(this.sessionDir, file)); } catch (_) {}
                    });
                }
                const freshState = await useMultiFileAuthState(this.sessionDir);
                state = freshState.state;
                saveCreds = freshState.saveCreds;
            } catch (e) {
                console.error(`[${this.userId}] ⚠️ Failed to clean session folder:`, e.message);
            }
        }

        const usePairingCode = !!this.pendingPairingNumber && !state.creds.registered;

        const msgRetryCounterCache = new NodeCache();
        const logger = P({ level: "error" });

        let version = [2, 3000, 1017531287];
        try {
            const { version: latestVer } = await withTimeout(
                fetchLatestBaileysVersion(),
                15000,
                "Baileys version lookup"
            );
            version = latestVer;
        } catch (error) {
            console.warn(`[${this.userId}] Baileys version lookup unavailable: ${error.message}; using fallback version.`);
        }

        console.log(`[${this.userId}] Creating WhatsApp socket...`);
        const sock = makeWASocket({
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            logger,
            version,
            markOnlineOnConnect: true,
            browser: Browsers.ubuntu("Chrome"),
            msgRetryCounterCache,
            defaultQueryTimeoutMs: 60000,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            linkPreviewHighQuality: false,
            generateHighQualityLinkPreview: false,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
            getMessage: async (key) => {
                try {
                    const { getMessage: getMsg } = require("../firebox/messageModel");
                    const msg = await getMsg(key.id);
                    return msg ? msg.content : undefined;
                } catch (_) { return undefined; }
            }
        });

        console.log(`[${this.userId}] WhatsApp socket created; waiting for connection.update.`);
        console.log(`[${this.userId}] Command handler ready with ${commands.size} command aliases.`);
        this.sock = sock;
        // Install the watchdog before any awaited post-login initialization.
        // Otherwise an exception during settings/newsletter initialization can
        // leave a dead socket with isReconnecting stuck and no recovery timer.
        this._startHealthWatchdog(sock);
        // Attach instance-level trackers to sock for commandHandler/automation
        sock.myJid = this.myJid;
        sock.stormTracker = {};
        sock.presenceTracker = {};
        sock.alwaysOnlineTracker = 0;
        sock.spamTracker = {};
        sock.newsletterJid = this.newsletterJid;
        sock.newsletterName = this.newsletterName;

        // Wrap sendMessage for "View Channel" label
        const originalSendMessage = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, options = {}) => {
            const settings = this.settingsManager.get();
            if (!settings.hideViewChannel && this.newsletterJid) {
                if (content && typeof content === "object" && !content.delete && !content.react) {
                    if (!content.contextInfo) content.contextInfo = {};
                    if (!content.contextInfo.forwardedNewsletterMessageInfo) {
                        content.contextInfo.forwardingScore = 999;
                        content.contextInfo.isForwarded = true;
                        content.contextInfo.forwardedNewsletterMessageInfo = {
                            newsletterJid: this.newsletterJid,
                            newsletterName: this.newsletterName,
                            serverMessageId: 1
                        };
                    }
                }
            }
            return await originalSendMessage(jid, content, options);
        };

        // SESSION_ID watchdog
        if (this.sessionId && !this.sessionIdInvalid) {
            const wdTimer = setTimeout(() => {
                if (!sock.user) {
                    console.log(`[${this.userId}] ⚠️ Session ID failed to connect within 30s. Enabling QR fallback.`);
                    this.sessionIdFailed = true;
                }
            }, 30000);
            if (wdTimer.unref) wdTimer.unref();
        }

        sock.ev.on("creds.update", saveCreds);

        // Safety net: if the underlying WebSocket closes without triggering
        // connection.update close while the bot still thinks it's online, recover.
        if (typeof sock.ws?.on === "function") {
            sock.ws.on("close", () => {
                const t = setTimeout(() => {
                    if (!this.stopped && this.sock === sock && this.status === "online" && !this.isReconnecting) {
                        console.warn(`[${this.userId}] ⚠️ WebSocket closed silently; scheduling reconnect.`);
                        this._clearTimers();
                        try { sock.end(new Error("WebSocket closed safety recovery")); } catch (_) {}
                        if (this.sock === sock) {
                            this.sock = null;
                            this.status = "offline";
                            this._scheduleReconnect(3000);
                        }
                    }
                }, 3000);
                if (t.unref) t.unref();
            });
        }

        sock.ev.on("connection.update", (update) => {
            Promise.resolve().then(async () => {
            const { connection, lastDisconnect, qr } = update;

            // A 503 can leave the previous Baileys emitter draining after a
            // replacement socket has already been installed. Ignore every
            // late event from that stale socket; otherwise its close/open
            // callbacks can flip the active instance offline or schedule a
            // second reconnect over the healthy replacement.
            if (this.sock !== sock) {
                console.log(`[${this.userId}] Ignoring connection.update from stale socket (${connection || "unknown"}).`);
                return;
            }

            if (qr) this.latestQr = qr;

            // Trigger pairing code on the QR event — this is when WhatsApp signals
            // the connection is ready, ensuring the code is cryptographically valid.
            if (qr && usePairingCode && this.pendingPairingNumber && !this.pairingCodeRequested) {
                this.pairingCodeRequested = true;
                try {
                    // WhatsApp may emit the first QR while the replacement socket is
                    // still completing its handshake. Give the socket a short settle
                    // window and reject stale-socket results after a restart.
                    await new Promise(resolve => setTimeout(resolve, 1500));
                    if (this.sock !== sock || !this.pendingPairingNumber) throw new Error("Pairing socket was replaced; retry the request.");
                    const pNum = this.pendingPairingNumber.replace(/[^0-9]/g, "");
                    if (!/^\d{7,15}$/.test(pNum)) throw new Error("Invalid phone number for WhatsApp pairing.");
                    const code = await sock.requestPairingCode(pNum);
                    console.log(`[${this.userId}] 🔗 Pairing code: ${code}`);
                    if (this.pairingCodeResolve) {
                        this.pairingCodeResolve(code);
                        this.pairingCodeResolve = null;
                        this.pairingCodeReject = null;
                    }
                    this.pendingPairingNumber = null;
                } catch (err) {
                    console.error(`[${this.userId}] ❌ Pairing code error:`, err.message);
                    if (this.pairingCodeReject) {
                        this.pairingCodeReject(err);
                        this.pairingCodeResolve = null;
                        this.pairingCodeReject = null;
                    }
                    this.pairingCodeRequested = false;
                }
            }

            if (qr && (!this.sessionId || this.sessionIdFailed) && !usePairingCode) {
                console.log(`[${this.userId}] 📱 QR code available`);
            }

            if (connection === "open") {
                this.latestQr = null;
                this.isReconnecting = false;
                this.consecutiveFailures = 0;
                this.status = "online";
                this.botStartTime = Math.floor(Date.now() / 1000);
                this.lastActivityAt = Date.now();

                // Set myJid immediately before any async work so early messages
                // see the active identity right away.
                const rawMyJid = (sock.user && sock.user.id) || "";
                const cleanJid = rawMyJid.split(":")[0];
                const domain = rawMyJid.includes("@lid") ? "@lid" : "@s.whatsapp.net";
                this.myJid = cleanJid ? cleanJid + domain : "";
                sock.myJid = this.myJid;
                console.log(`[${this.userId}] ✅ Bot connected!`);

                // A WhatsApp 503 can emit an apparently successful `open`
                // while Baileys is still holding inbound events in its
                // buffer. Flush immediately instead of waiting for the
                // normal watchdog cycle.
                if (typeof sock.ev?.isBuffering === "function" && sock.ev.isBuffering()) {
                    try {
                        sock.ev.flush();
                        console.log(`[${this.userId}] ✅ Flushed Baileys event buffer after reconnect.`);
                    } catch (error) {
                        console.warn(`[${this.userId}] ⚠️ Could not flush Baileys event buffer: ${error.message}`);
                    }
                }

                // Validate a replacement socket shortly after a 503/open
                // cycle. The normal watchdog runs every 45 seconds, which
                // leaves a silent socket looking online for too long.
                if (this.postOpenCheckTimer) clearTimeout(this.postOpenCheckTimer);
                this.postOpenCheckTimer = setTimeout(async () => {
                    this.postOpenCheckTimer = null;
                    if (this.stopped || this.sock !== sock || this.status !== "online") return;
                    try {
                        const wsOpen = sock.ws && (
                            sock.ws.isOpen === true ||
                            sock.ws.readyState === 1 ||
                            sock.ws.socket?.readyState === 1
                        );
                        if (!wsOpen) throw new Error("WebSocket not open after connection recovery");
                        // Use the same stable Baileys probe as the older
                        // combined bot. A hand-built low-level IQ ping can
                        // provoke service-unavailable (503) responses.
                        const probe = sock.fetchBlocklist();
                        await withTimeout(probe, 15000, "Post-open WhatsApp probe");
                        this.lastActivityAt = Date.now();
                    } catch (error) {
                        console.error(`[${this.userId}] ⚠️ Post-open socket probe failed: ${error.message}`);
                        this._clearTimers();
                        try { sock.end(new Error("Post-open socket probe failed")); } catch (_) {}
                        if (this.sock === sock) {
                            this.sock = null;
                            this.status = "offline";
                            this.isReconnecting = false;
                            this._scheduleReconnect(3000);
                        }
                    }
                }, 10000);
                if (this.postOpenCheckTimer.unref) this.postOpenCheckTimer.unref();

                // Init DB
                try {
                    const { initDb } = require("../firebox/db");
                    await initDb();
                } catch (_) {}

                // Load settings
                await this._runInContext(async () => {
                    await this.settingsManager.load();
                });

                const settings = this.settingsManager.get();

                if (settings.alwaysOnline) {
                    await sock.sendPresenceUpdate("available").catch(() => {});
                }

                if (this.alwaysOnlineInterval) clearInterval(this.alwaysOnlineInterval);
                this.alwaysOnlineInterval = setInterval(async () => {
                    if (this.stopped || this.sock !== sock || this.status !== "online") return;
                    const s = this.settingsManager.get();
                    if (s.alwaysOnline) await sock.sendPresenceUpdate("available").catch(() => {});
                }, 15000);
                if (this.alwaysOnlineInterval.unref) this.alwaysOnlineInterval.unref();

                // Resolve newsletter JID in the background so it never stalls open handling
                sock.newsletterMetadata("invite", "0029Vb8elJp77qVJlCeiNX26")
                    .then((metadata) => {
                        if (metadata && metadata.id && this.sock === sock) {
                            this.newsletterJid = metadata.id;
                            this.newsletterName = metadata.subject || "Firebox Bot Updates";
                            sock.newsletterJid = this.newsletterJid;
                            sock.newsletterName = this.newsletterName;
                        }
                    })
                    .catch(() => {});

                console.log(`[${this.userId}] 📊 Connected as ${this.myJid}`);

            }

            if (connection === "close") {
                this.isReconnecting = false;
                this.status = "offline";
                this._clearTimers();

                if (this.stopped) return;

                const statusCode = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.output?.payload?.statusCode;
                console.log(`[${this.userId}] 🔌 Disconnected. Status: ${statusCode}`);

                if (statusCode === DisconnectReason.loggedOut) {
                    // WhatsApp has invalidated this device. Retrying the same
                    // MongoDB credentials only creates an endless "Logging in"
                    // loop, so remove the persisted auth and wait for pairing.
                    try {
                        const { clearDatabaseAuthState } = require("../firebox/dbAuth");
                        await clearDatabaseAuthState(`saas_${this.userId}`);
                    } catch (error) {
                        console.error(`[${this.userId}] Failed to clear logged-out auth:`, error.message);
                    }
                    this.sessionId = null;
                    this.sessionIdInvalid = true;
                    this.sessionInvalidated = true;
                    this.wipeSession();
                    this.hasWipedSessionOnStartup = false;
                    console.log(`[${this.userId}] Auth state cleared. Waiting for a new pairing.`);
                    return;
                }

                if (this.pairingRestartInProgress) {
                    this.pairingRestartInProgress = false;
                    this._scheduleReconnect(2000);
                    return;
                }

                const isNetworkError =
                    lastDisconnect?.error?.code === "ENOTFOUND" ||
                    lastDisconnect?.error?.code === "EAI_AGAIN" ||
                    lastDisconnect?.error?.code === "ECONNREFUSED" ||
                    lastDisconnect?.error?.code === "ETIMEDOUT" ||
                    lastDisconnect?.error?.code === "ECONNRESET" ||
                    statusCode === DisconnectReason.connectionLost ||
                    statusCode === DisconnectReason.connectionClosed ||
                    statusCode === DisconnectReason.timedOut;

                if (!isNetworkError) this.consecutiveFailures++;

                if (this.consecutiveFailures >= 5) {
                    this.consecutiveFailures = 0;
                    this.hasWipedSessionOnStartup = false;
                    if (this.sessionId) {
                        this.sessionIdInvalid = true;
                        this.sessionId = null;
                    }
                    // A repeated 515 can come from stale persisted Baileys
                    // credentials. Clearing only the local folder causes the
                    // next MongoDB-backed reconnect to reuse the same session.
                    try {
                        const { clearDatabaseAuthState } = require("../firebox/dbAuth");
                        await clearDatabaseAuthState(`saas_${this.userId}`);
                        this.sessionInvalidated = true;
                        console.log(`[${this.userId}] 🧹 Cleared stale MongoDB auth state after repeated disconnects. Pair again.`);
                    } catch (error) {
                        console.error(`[${this.userId}] Failed to clear stale MongoDB auth:`, error.message);
                    }
                    this.wipeSession();
                    this._scheduleReconnect(5000);
                } else {
                    const delay = 10000;
                    this._scheduleReconnect(delay);
                }
            }
            }).catch(error => {
                console.error(`[${this.userId}] ❌ Connection event failed:`, error.message);
                if (this.stopped || this.sock !== sock) return;
                this._clearTimers();
                try { sock.end(new Error("Connection event recovery")); } catch (_) {}
                this.sock = null;
                this.status = "offline";
                this.isReconnecting = false;
                this._scheduleReconnect(5000);
            });
        });

        // Message events — wrap in per-user context
        sock.ev.on("messages.upsert", (upsert) => this._handleMessagesUpsert(sock, upsert));

        sock.ev.on("messages.update", (update) => {
            this._runInContext(() => handleMessageDelete(sock, update))
                .catch(err => console.error(`[${this.userId}] Message update error:`, err));
        });

        sock.ev.on("call", async (calls) => {
            const settings = this.settingsManager.get();
            if (settings.antiCall) {
                for (const call of calls) {
                    if (call.status === "offer") {
                        await sock.rejectCall(call.id, call.from).catch(() => {});
                    }
                }
            }
        });

        sock.ev.on("group-participants.update", async (update) => {
            try {
                const { id, participants, action } = update;
                const settings = this.settingsManager.get();

                const statsKey = `group_stats_${id}`;
                const stats = this.store.get(statsKey, { total: 0, members: {}, joins: 0, leaves: 0, hourly: {}, daily: {} });
                if (action === "add") stats.joins = Number(stats.joins || 0) + participants.length;
                if (action === "remove" || action === "leave") stats.leaves = Number(stats.leaves || 0) + participants.length;
                this.store.set(statsKey, stats);

                if (action === "add" && this.store.get(`antiraid_${id}`, false) && participants.length >= 3) {
                    await sock.groupParticipantsUpdate(id, participants, "remove").catch(() => {});
                    await sock.sendMessage(id, { text: `🛡️ Anti-raid removed ${participants.length} simultaneous join(s).` }).catch(() => {});
                    return;
                }

                const localMode = this.store.get(`events_mode_${id}`, null);
                const isActive = localMode !== null ? (localMode === "on") : settings.groupEventsGlobal;
                if (!isActive) return;

                const metadata = await sock.groupMetadata(id).catch(() => null);
                if (!metadata) return;

                const time = new Date().toLocaleTimeString("en-GB", { hour12: false });
                const groupName = metadata.subject || "";
                const memberCount = metadata.participants?.length || 0;

                for (const participant of participants) {
                    const userMention = `@${participant.split("@")[0]}`;
                    if (action === "add") {
                        const msgTemplate = this.store.get(`welcome_msg_${id}`, null) || settings.welcomeMsg;
                        const msg = msgTemplate.replace(/@user/g, userMention).replace(/@group/g, groupName).replace(/{count}/g, memberCount);
                        await sock.sendMessage(id, { text: msg, mentions: [participant] }).catch(() => {});
                    } else if (action === "remove") {
                        const msgTemplate = this.store.get(`goodbye_msg_${id}`, null) || settings.goodbyeMsg;
                        const msg = msgTemplate.replace(/@user/g, userMention).replace(/@group/g, groupName);
                        await sock.sendMessage(id, { text: msg, mentions: [participant] }).catch(() => {});
                    }
                }
            } catch (err) {
                console.error(`[${this.userId}] group-participants error:`, err.message);
            }
        });
    }

    _handleMessagesUpsert(sock, upsert, handlers = {}) {
        const dispatchAutomation = handlers.handleAutomation || handleAutomation;
        const dispatchMessages = handlers.handleMessages || handleMessages;

        this.lastActivityAt = Date.now();
        const messages = Array.isArray(upsert?.messages) ? upsert.messages : [];
        console.log(`[${this.userId}] messages.upsert type=${upsert?.type || "unknown"} count=${messages.length}`);
        const isNotify = upsert?.type === "notify";
        const isAppend = upsert?.type === "append";
        if (!isNotify && !isAppend) return;

        const nowSec = Math.floor(Date.now() / 1000);
        for (const m of messages) {
            if (!m) continue;
            // Baileys normally places Status updates under
            // m.key.remoteJid/status@broadcast, but restored sessions and
            // some protocol versions can expose the JID/participant on the
            // message object instead. Normalize both forms before applying
            // the ordinary chat filters.
            const messageJid = m.key?.remoteJid || m.remoteJid;
            const isStatus = messageJid === "status@broadcast";
            if (isStatus) {
                m.key = m.key || {};
                m.key.remoteJid = "status@broadcast";
                if (!m.key.participant && m.participant) m.key.participant = m.participant;
                console.log(`[${this.userId}] Status update received participant=${m.key.participant || "unknown"} id=${m.key.id || "unknown"}`);
            }
            const msgTime = extractTimestampSeconds(m.messageTimestamp);
            // WhatsApp can queue live messages while the replacement socket
            // is completing its handshake. A five-second cutoff drops those
            // messages and makes a successful reconnect look dead. Ignore
            // only genuinely old history; Status messages are handled by the
            // dedicated automation branch below.
            if (!isStatus && this.botStartTime && msgTime && msgTime < this.botStartTime - 120) {
                console.log(`[${this.userId}] Ignoring pre-connect message ${m.key?.id || "unknown"}.`);
                continue;
            }
            // A restored Baileys session can deliver a newly received
            // message as `append`. Reject only genuinely old (>120s) append
            // messages, never live ones arriving minutes/hours after connect.
            if (!isStatus && isAppend && msgTime && nowSec - msgTime > 120) {
                console.log(`[${this.userId}] Ignoring non-live append message ${m.key?.id || "unknown"} (${nowSec - msgTime}s old).`);
                continue;
            }

            this._runInContext(() => {
                // Run automation independently. A slow or failed automation
                // task must never prevent command dispatch for this message.
                dispatchAutomation(sock, m)
                    .catch(err => console.error(`[${this.userId}] Automation error:`, err));
                if (m.message) {
                    dispatchMessages(sock, { messages: [m], type: "notify" })
                        .then(() => console.log(`[${this.userId}] Message handling finished for ${m.key?.id || "unknown"}.`))
                        .catch(err => console.error(`[${this.userId}] Message handling error:`, err));
                }
            });
        }
    }

    _clearTimers() {
        if (this.alwaysOnlineInterval) { clearInterval(this.alwaysOnlineInterval); this.alwaysOnlineInterval = null; }
        if (this.healthCheckInterval) { clearInterval(this.healthCheckInterval); this.healthCheckInterval = null; }
        if (this.postOpenCheckTimer) { clearTimeout(this.postOpenCheckTimer); this.postOpenCheckTimer = null; }
    }

    _scheduleReconnect(delayMs = 5000) {
        if (this.stopped || this.reconnectTimer) return;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this._connectionLogic().catch(error => {
                console.error(`[${this.userId}] ❌ Reconnect failed:`, error.message);
                this.isReconnecting = false;
                this.status = "offline";
                this._scheduleReconnect(Math.min(Math.max(delayMs * 2, 5000), 60000));
            });
        }, delayMs);
        if (this.reconnectTimer.unref) this.reconnectTimer.unref();
    }

    async _runWatchdogCheck(sock) {
        if (this.stopped || this.sock !== sock) return;
        try {
            const wsClosed = Boolean(!sock || !sock.ws || sock.ws.isClosed === true || sock.ws.readyState === 3 || sock.ws.socket?.readyState === 3);
            const wsOpen = Boolean(sock && sock.ws && (
                sock.ws.isOpen === true ||
                sock.ws.readyState === 1 ||
                (sock.ws.socket && sock.ws.socket.readyState === 1)
            ));

            if (this.status === "connecting") {
                const stalledMs = Date.now() - (this.connectingStartedAt || Date.now());
                if (wsClosed && stalledMs > 15000) {
                    throw new Error("WebSocket closed during handshake");
                }
                if (stalledMs > 3 * 60 * 1000 && !this.latestQr && !this.pairingCodeResolve) {
                    throw new Error("Connection handshake stalled");
                }
                return;
            }

            if (this.status !== "online") return;
            if (!wsOpen) throw new Error("WebSocket not open");

            // Ensure Baileys event buffer never stays stuck and holds messages.upsert
            if (typeof sock.ev?.isBuffering === "function" && sock.ev.isBuffering()) {
                try { sock.ev.flush(); } catch (_) {}
            }

            // Use the stable Baileys probe used by the older combined bot.
            // Do not send a hand-built low-level IQ ping here: repeated IQ
            // probes were unique to the separated server and correlated with
            // its 503/reconnect cycle.
            await withTimeout(sock.fetchBlocklist(), 15000, "Watchdog blocklist probe");
            this.lastActivityAt = Date.now();
        } catch (err) {
            console.error(`[${this.userId}] ⚠️ Watchdog failed:`, err.message);
            this._clearTimers();
            try { sock.end(new Error("Health watchdog reconnect")); } catch (_) {}
            if (this.sock === sock) {
                this.sock = null;
                this.status = "offline";
                this.isReconnecting = false;
                this._scheduleReconnect(3000);
            }
        }
    }

    _startHealthWatchdog(sock) {
        if (this.healthCheckInterval) clearInterval(this.healthCheckInterval);
        this.healthCheckInterval = setInterval(() => this._runWatchdogCheck(sock), 3 * 60 * 1000);
        if (this.healthCheckInterval.unref) this.healthCheckInterval.unref();
    }
}

module.exports = BotInstance;
