const express = require("express");
const botManager = require("./botManager");
const tokenRegistry = require("./tokenRegistry");
const { requireSignedAiRequest } = require("./internalAuth");

const router = express.Router();
const attempts = new Map();
const WINDOW_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function rateLimit(userId) {
    const now = Date.now();
    const recent = (attempts.get(userId) || []).filter(timestamp => timestamp > now - WINDOW_MS);
    if (recent.length >= MAX_ATTEMPTS) return false;
    recent.push(now);
    attempts.set(userId, recent);
    return true;
}

router.post("/create-token", requireSignedAiRequest, async (req, res) => {
    const { action, userId, phone } = req.body || {};
    const cleanPhone = String(phone || "").replace(/\D/g, "");
    if (action !== "bot.create_token" || !String(userId || "").trim()) return res.status(403).json({ error: "This client is not authorized for the requested operation." });
    if (cleanPhone.length < 7 || cleanPhone.length > 15) return res.status(400).json({ error: "Invalid phone number. Include country code, digits only." });
    try {
        const token = await tokenRegistry.create(cleanPhone);
        return res.status(201).json({
            token,
            phone: cleanPhone,
            paymentRequired: !require("./paymentAccess").isFreePairing(),
            workspaceUrl: process.env.FIREBOX_BOT_WORKSPACE_URL || process.env.FIREBOX_PUBLIC_URL || "https://spiritedbotv5.firebox.live",
        });
    } catch (error) {
        if (String(error.message || "").includes("already has a Firebox token")) {
            try {
                const existing = await tokenRegistry.resolveByPhone(cleanPhone);
                return res.json({ existing: true, phone: cleanPhone, paymentRequired: existing.record.requiresPayment === true && !require("./paymentAccess").isFreePairing(), workspaceUrl: process.env.FIREBOX_BOT_WORKSPACE_URL || process.env.FIREBOX_PUBLIC_URL || "https://spiritedbotv5.firebox.live" });
            } catch (lookupError) {
                return res.status(400).json({ error: lookupError.message || error.message || "Could not resolve the existing Firebox token." });
            }
        }
        return res.status(400).json({ error: error.message || "Could not create the Firebox token." });
    }
});

router.post("/token-status-by-phone", requireSignedAiRequest, async (req, res) => {
    const { action, userId, phone } = req.body || {};
    if (action !== "bot.token_status_by_phone" || !String(userId || "").trim()) return res.status(403).json({ error: "This client is not authorized for the requested operation." });
    try {
        const existing = await tokenRegistry.resolveByPhone(phone);
        const paymentRequired = existing.record.requiresPayment === true && !require("./paymentAccess").isFreePairing();
        return res.json({ active: existing.record.status === "active" && !paymentRequired, paymentRequired, workspaceUrl: process.env.FIREBOX_BOT_WORKSPACE_URL || process.env.FIREBOX_PUBLIC_URL || "https://spiritedbotv5.firebox.live" });
    } catch (error) {
        return res.status(400).json({ error: error.message || "Could not check the existing token." });
    }
});

router.post("/generate-pairing-by-phone", requireSignedAiRequest, async (req, res) => {
    const { action, userId, phone } = req.body || {};
    const cleanUserId = String(userId || "").trim();
    if (action !== "bot.generate_pairing_by_phone" || !cleanUserId) return res.status(403).json({ error: "This client is not authorized for the requested operation." });
    try {
        const resolved = await tokenRegistry.resolveByPhone(phone);
        if (resolved.record.requiresPayment === true && !require("./paymentAccess").isFreePairing()) return res.status(402).json({ error: "A paid access plan is required before generating a pairing code." });
        const inst = botManager.get(resolved.record.tokenHash);
        if (inst.status === "online") return res.json({ ok: true, restored: true, code: "SESSION RESTORED" });
        if (inst.status === "offline" && !inst.isReconnecting) inst.start().catch(() => {});
        const code = await inst.triggerPairingRestart(resolved.phone);
        await tokenRegistry.markUsed(resolved);
        return res.json({ ok: true, code });
    } catch (error) {
        return res.status(error.status || 500).json({ error: error.message || "Failed to generate pairing code." });
    }
});

router.post("/token-status", requireSignedAiRequest, async (req, res) => {
    const { action, userId, token } = req.body || {};
    if (action !== "bot.token_status" || !String(userId || "").trim()) return res.status(403).json({ error: "This client is not authorized for the requested operation." });
    try {
        const record = await tokenRegistry.resolveForPayment(token);
        const expired = record.record.expiresAt && Date.parse(record.record.expiresAt) <= Date.now();
        return res.json({ active: record.record.status === "active" && !expired, paymentRequired: record.record.status !== "active", expired });
    } catch (error) {
        return res.status(400).json({ error: error.message || "Could not check token status." });
    }
});

router.post("/generate-pairing", requireSignedAiRequest, async (req, res) => {
    const { action, userId, phone, token } = req.body || {};
    const cleanPhone = String(phone || "").replace(/\D/g, "");
    const cleanUserId = String(userId || "").trim();
    if (action !== "bot.generate_pairing" || !cleanUserId) return res.status(403).json({ error: "This client is not authorized for the requested operation." });
    if (cleanPhone.length < 7 || cleanPhone.length > 15) return res.status(400).json({ error: "Invalid phone number. Include country code, digits only." });
    if (!rateLimit(cleanUserId)) return res.status(429).json({ error: "Pairing attempt limit exceeded. Try again later." });

    try {
        const resolved = await tokenRegistry.resolve(token);
        if (resolved.phone !== cleanPhone) return res.status(403).json({ error: "The token is not authorized for this phone number." });
        const inst = botManager.get(resolved.record.tokenHash);
        if (inst.status === "online") {
            await tokenRegistry.markUsed(resolved);
            return res.json({ ok: true, restored: true, code: "SESSION RESTORED" });
        }
        if (inst.status === "offline" && !inst.isReconnecting) inst.start().catch(() => {});
        const code = await inst.triggerPairingRestart(cleanPhone);
        await tokenRegistry.markUsed(resolved);
        return res.json({ ok: true, code });
    } catch (error) {
        return res.status(error.status || 500).json({ error: error.message || "Failed to generate pairing code." });
    }
});

module.exports = router;
