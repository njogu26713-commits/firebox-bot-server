const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 5000;

function isStatusReactionEvent(message) {
    return Boolean(message?.message?.reactionMessage);
}

function createStatusEventDeduper({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = Date.now } = {}) {
    const seen = new Map();

    return function isDuplicateStatus(message, timestamp = now()) {
        const id = String(message?.key?.id || "");
        if (!id) return false;

        const participant = String(message?.key?.participant || message?.participant || "");
        const eventKey = `${participant}:${id}`;
        const expiresAt = seen.get(eventKey);
        if (expiresAt && expiresAt > timestamp) return true;

        // Remove expired entries and keep memory bounded for long-running bots.
        for (const [key, expiry] of seen) {
            if (expiry <= timestamp) seen.delete(key);
        }
        while (seen.size >= maxEntries) {
            seen.delete(seen.keys().next().value);
        }
        seen.set(eventKey, timestamp + ttlMs);
        return false;
    };
}

module.exports = { createStatusEventDeduper, isStatusReactionEvent };
