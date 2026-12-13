/**
 * Firebox Bot — SaaS Server
 *
 * The original Firebox Bot browser session remains available for bot setup.
 * The optional server registry uses a separate password-authenticated account
 * stored in the existing local application database directory.
 */

const fireboxWebhook = require("./saas/fireboxWebhook");
const botManager = require("./saas/botManager");
const liveLogs = require("./saas/liveLogs");

// ── Log noise filter ──────────────────────────────────────────────────────────
const _origError = console.error.bind(console);
const _origLog   = console.log.bind(console);
const printable = value => {
    if (value instanceof Error) return value.stack || value.message;
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch (_) { return String(value); }
};

const CLEAN_SIGNAL_ERRORS = [
    { match: "Bad MAC",                                           msg: "⚠️  [Signal] Corrupt session key — will auto-refresh." },
    { match: "No matching sessions found",                        msg: "⚠️  [Signal] No session found — awaiting key exchange." },
    { match: "No session found to decrypt",                       msg: "⚠️  [Signal] Missing sender key — will resolve automatically." },
    { match: "Failed to decrypt message with any known session",  msg: "⚠️  [Signal] All session keys failed." },
    { match: "Closing open session in favor of incoming prekey",  msg: "ℹ️  [Signal] Re-keying session." },
    { match: "Closing session:",                                   msg: "ℹ️  [Signal] Closing stale session." },
    { match: "Decrypted message with closed session",             msg: "ℹ️  [Signal] Decrypted via closed session (harmless)." },
    { match: "transaction failed, rolling back",                  msg: "⚠️  [Signal] Transaction rollback (non-fatal)." },
    { match: "_chains",         msg: null },
    { match: "registrationId",  msg: null },
    { match: "currentRatchet",  msg: null },
    { match: "pendingPreKey",   msg: null },
    { match: "indexInfo",       msg: null },
    { match: "baseKeyType",     msg: null },
    { match: "ephemeralKeyPair",msg: null },
];

const _logCooldowns = new Map();
const COOLDOWN_MS = 30_000;

function interceptLog(originalFn, args) {
    const raw = String(args[0] ?? "");
    liveLogs.add("server", args.map(printable).join(" "), originalFn === _origError ? "error" : "info");
    for (const { match, msg } of CLEAN_SIGNAL_ERRORS) {
        if (raw.includes(match)) {
            if (msg === null) return;
            const now = Date.now();
            if (now - (_logCooldowns.get(match) || 0) >= COOLDOWN_MS) {
                _logCooldowns.set(match, now);
                _origLog(msg);
            }
            return;
        }
    }
    originalFn(...args);
}

console.error = (...args) => interceptLog(_origError, args);
console.log   = (...args) => interceptLog(_origLog,   args);

process.on("unhandledRejection", (reason) => _origError("⚠️ Unhandled Rejection:", reason));
process.on("uncaughtException",  (error)  => _origError("⚠️ Uncaught Exception:", error));

// ── Express ───────────────────────────────────────────────────────────────────
const express = require("express");
const session = require("express-session");
const cors = require("cors");

const app = express();
// Railway, Render, and similar platforms provide the listening port through
// PORT. Falling back to 3000 keeps local development unchanged.
const PORT = Number.parseInt(process.env.PORT, 10) || 3000;

const allowedOrigins = String(process.env.FRONTEND_URL || "")
    .split(",")
    .map(origin => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        // Permit health checks and server-to-server requests without an Origin header.
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new Error("Origin is not allowed by the API CORS policy."));
    },
    credentials: true,
}));

if (process.env.NODE_ENV === "production") app.set("trust proxy", 1);

app.use(express.json({
    verify(req, _res, buffer) {
        const path = req.originalUrl.split("?")[0];
        if (path === "/api/paystack/webhook" || path.startsWith("/api/internal/ai/")) {
            req.rawBody = Buffer.from(buffer);
        }
    },
}));
app.use(express.urlencoded({ extended: true }));

app.post("/api/website-logs", (req, res) => {
    const level = ["info", "warn", "error"].includes(req.body?.level) ? req.body.level : "info";
    const message = String(req.body?.message || "").trim();
    if (message) liveLogs.add("website", message, level);
    return res.sendStatus(204);
});

app.use(session({
    secret: process.env.SESSION_SECRET || require("crypto").randomBytes(32).toString("hex"),
    resave: false,
    saveUninitialized: true,
    cookie: {
        secure: process.env.NODE_ENV === "production",
        httpOnly: true,
        sameSite: process.env.NODE_ENV === "production" && allowedOrigins.length ? "none" : "lax",
        maxAge: 30 * 24 * 60 * 60 * 1000,   // 30 days
    },
}));

// Paystack webhooks are authenticated against the exact raw request bytes.
const paystackWebhookService = require("./saas/paystackPayments").createPaystackService({
    tokenRegistry: require("./saas/tokenRegistry"),
});
app.post("/api/paystack/webhook", async (req, res) => {
    try {
        await paystackWebhookService.handleWebhook({
            rawBody: req.rawBody,
            signature: req.get("x-paystack-signature"),
        });
        return res.sendStatus(200);
    } catch (error) {
        return res.status(error.status || 500).json({ error: error.message || "Paystack webhook processing failed." });
    }
});

// ── Bot API (/api/bot/*) ──────────────────────────────────────────────────────
app.use("/api/auth", require("./saas/authApiRoutes"));
app.use("/api/admin", require("./saas/adminApiRoutes"));
app.use("/api/bot", require("./saas/userApiRoutes"));
app.use("/api/internal/ai", require("./saas/internalAiApi"));
const { createDatabaseApiRouter } = require("./saas/fireboxDatabaseApi");
const { requireAdmin } = require("./saas/adminAuth");
app.use("/api/firebox-database/v1", createDatabaseApiRouter());
// Control Room's configured base URL points directly at the bot service and
// expects this stable, unversioned database API contract.
app.use("/api/firebox/database", createDatabaseApiRouter());
app.use("/api/admin/firebox-database", require("./saas/fireboxDatabaseApi").createAdminRouter(requireAdmin));

app.get("/", (_req, res) => res.status(200).json({
    service: "Firebox Bot SaaS",
    status: "online",
    health: "/health",
}));
app.get("/health", (_req, res) => res.send("🤖 Firebox Bot SaaS is Online!"));

app.use((err, req, res, next) => {
    if (err && (err.name === "MongooseError" || err.name === "MongoNetworkError" || String(err.message || "").includes("buffering timed out"))) {
        console.warn("[AI Studio] Database offline — returning mock empty response");
        if (req.method === "GET") {
            return res.json(req.path.endsWith("s") || req.path.endsWith("s/") ? [] : {});
        }
        return res.status(503).json({ error: "Service temporarily unavailable (database offline)" });
    }
    next(err);
});

// ── Listen ────────────────────────────────────────────────────────────────────
app.listen(PORT, "0.0.0.0", () => {
    console.log(`🌍 Firebox Bot SaaS listening on port ${PORT}`);
    fireboxWebhook.start();
    botManager.restorePersisted().catch((error) => console.error("❌ Persistent bot restore failed:", error.message));
});
