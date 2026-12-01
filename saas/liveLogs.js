const MAX_ENTRIES = 500;
const entries = [];
const subscribers = new Set();
let nextId = 1;

function normalizeLevel(level) {
    return ["info", "warn", "error"].includes(level) ? level : "info";
}

function add(channel, message, level = "info") {
    const entry = {
        id: nextId++,
        channel: channel === "website" ? "website" : "server",
        level: normalizeLevel(level),
        message: String(message || "").slice(0, 2000),
        timestamp: new Date().toISOString(),
    };
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    for (const subscriber of subscribers) {
        try { subscriber(entry); } catch (_) { subscribers.delete(subscriber); }
    }
    return entry;
}

function recent({ channel, since, limit = 200 } = {}) {
    const sinceId = Number(since || 0);
    const max = Math.min(Math.max(Number(limit) || 200, 1), MAX_ENTRIES);
    return entries
        .filter(entry => (!channel || entry.channel === channel) && entry.id > sinceId)
        .slice(-max);
}

function subscribe(listener) {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
}

function clear(channel) {
    if (!channel) entries.length = 0;
    else {
        for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].channel === channel) entries.splice(i, 1);
        }
    }
}

module.exports = { add, recent, subscribe, clear };
