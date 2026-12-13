const express = require("express");
const botManager = require("./botManager");
const tokenRegistry = require("./tokenRegistry");
const { requireSignedAiRequest } = require("./internalAuth");

const router = express.Router();
const attempts = new Map();
const WINDOW_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function allowedPairing(phone) {
    return tokenRegistry.listAdmin().then(records => records.some(record => {
        if (record.phone !== phone || !["active", "payment_required"].includes(record.status)) return false;
        return !record.expiresAt || Date.parse(record.expiresAt) >= Date.now();
    }));
}

function rateLimit(userId) {
    const now = Date.now();
    const recent = (attempts.get(userId) || []).filter(timestamp => timestamp > now - WINDOW_MS);
    if (recent.length >= MAX_ATTEMPTS) return false;
    recent.push(now);
    attempts.set(userId, recent);
    return true;
}

router.post("/generate-pairing", requireSignedAiRequest, async (req, res) => {
    const { action, userId, phone } = req.body || {};
    const cleanPhone = String(phone || "").replace(/\D/g, "");
    const cleanUserId = String(userId || "").trim();

    if (action !== "bot.generate_pairing" || !cleanUserId) {
        return res.status(403).json({ error: "This client is not authorized for the requested operation." });
    }
    if (cleanPhone.length < 7 || cleanPhone.length > 15) {
        return res.status(400).json({ error: "Invalid phone number. Include country code, digits only." });
    }
    if (!rateLimit(cleanUserId)) {
        return res.status(429).json({ error: "Pairing attempt limit exceeded. Try again later." });
    }

    try {
        if (!(await allowedPairing(cleanPhone))) {
            return res.status(403).json({ error: "This phone number is not authorized for Firebox Bot pairing." });
        }

        const inst = botManager.get(cleanUserId);
        if (inst.status === "online") {
            return res.status(409).json({ error: "Already connected. Disconnect first." });
        }
        if (inst.status === "offline" && !inst.isReconnecting) inst.start().catch(() => {});
        const code = await inst.triggerPairingRestart(cleanPhone);
        return res.json({ ok: true, code });
    } catch (error) {
        return res.status(500).json({ error: error.message || "Failed to generate pairing code." });
    }
});

module.exports = router;
