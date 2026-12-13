const crypto = require("crypto");

const usedNonces = new Map();
const MAX_SKEW_SECONDS = 60;
const NONCE_TTL_MS = 2 * 60 * 1000;

function cleanupNonces(now = Date.now()) {
    for (const [nonce, expiresAt] of usedNonces) {
        if (expiresAt <= now) usedNonces.delete(nonce);
    }
}

function requireSignedAiRequest(req, res, next) {
    const expectedClientId = process.env.FIREBOX_AI_CLIENT_ID || "firebox-ai";
    const secret = process.env.FIREBOX_AI_SIGNING_SECRET;
    const clientId = String(req.get("x-client-id") || "");
    const timestamp = String(req.get("x-timestamp") || "");
    const nonce = String(req.get("x-nonce") || "");
    const suppliedSignature = String(req.get("x-signature") || "").toLowerCase();

    if (!secret) {
        console.error("[Internal Auth] FIREBOX_AI_SIGNING_SECRET is not configured.");
        return res.status(503).json({ error: "Internal authentication is not configured." });
    }
    if (clientId !== expectedClientId || !/^\d{10,}$/.test(timestamp) || !/^[a-f0-9]{16,128}$/i.test(nonce) || !/^[a-f0-9]{64}$/.test(suppliedSignature)) {
        return res.status(401).json({ error: "Invalid internal authentication headers." });
    }

    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - Number(timestamp)) > MAX_SKEW_SECONDS) {
        return res.status(401).json({ error: "Expired internal request." });
    }

    cleanupNonces();
    if (usedNonces.has(nonce)) return res.status(401).json({ error: "Replayed internal request." });

    const rawBody = Buffer.isBuffer(req.rawBody)
        ? req.rawBody.toString("utf8")
        : JSON.stringify(req.body || {});
    const expected = crypto.createHmac("sha256", secret)
        .update(`${timestamp}.${nonce}.${rawBody}`, "utf8")
        .digest("hex");
    const suppliedBuffer = Buffer.from(suppliedSignature, "hex");
    const expectedBuffer = Buffer.from(expected, "hex");
    if (suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {
        return res.status(401).json({ error: "Invalid internal request signature." });
    }

    usedNonces.set(nonce, Date.now() + NONCE_TTL_MS);
    req.internalClientId = clientId;
    next();
}

function _resetForTests() {
    usedNonces.clear();
}

module.exports = { requireSignedAiRequest, _resetForTests };
