const jsonStore = require("../firebox/jsonStore");
const { getWarnings } = require("../database/warnings");
const { isOwner, isAdmin } = require("./middleware");

const key = (prefix, jid) => `${prefix}_${jid}`;

function getTarget(msg, args = [], fallback = null) {
    const context = msg?.message?.extendedTextMessage?.contextInfo;
    return context?.mentionedJid?.[0]
        || context?.participant
        || (args[0] && args[0].includes("@") ? args[0] : null)
        || fallback;
}

function getGroupStats(jid) {
    return jsonStore.get(key("group_stats", jid), {
        total: 0, firstMessageAt: null, lastMessageAt: null, members: {}, joins: 0, leaves: 0,
        hourly: {}, daily: {}
    });
}

function recordMessage(jid, sender, timestamp = Date.now()) {
    if (!jid?.endsWith("@g.us") || !sender) return;
    const stats = getGroupStats(jid);
    const now = Number(timestamp) > 10000000000 ? Number(timestamp) : Number(timestamp) * 1000 || Date.now();
    const date = new Date(now);
    const hour = String(date.getHours()).padStart(2, "0");
    const day = date.toISOString().slice(0, 10);
    stats.total = Number(stats.total || 0) + 1;
    stats.firstMessageAt = stats.firstMessageAt || now;
    stats.lastMessageAt = now;
    stats.members[sender] = Number(stats.members[sender] || 0) + 1;
    stats.hourly[hour] = Number(stats.hourly[hour] || 0) + 1;
    stats.daily[day] = Number(stats.daily[day] || 0) + 1;
    jsonStore.set(key("group_stats", jid), stats);
}

function recordParticipantEvent(jid, action, count = 1) {
    const stats = getGroupStats(jid);
    if (action === "add" || action === "invite") stats.joins = Number(stats.joins || 0) + count;
    if (action === "remove" || action === "leave") stats.leaves = Number(stats.leaves || 0) + count;
    jsonStore.set(key("group_stats", jid), stats);
}

function getSlowMode(jid) { return Number(jsonStore.get(key("slowmode", jid), 0)) || 0; }
function setSlowMode(jid, seconds) { jsonStore.set(key("slowmode", jid), Math.max(0, Number(seconds) || 0)); }
function getWarningLimit(jid) { return Number(jsonStore.get(key("warnlimit", jid), 3)) || 3; }
function setWarningLimit(jid, limit) { jsonStore.set(key("warnlimit", jid), Math.max(1, Math.min(20, Number(limit) || 3))); }

function addModLog(jid, entry) {
    const logs = jsonStore.get(key("modlogs", jid), []);
    logs.push({ ...entry, at: Date.now() });
    while (logs.length > 200) logs.shift();
    jsonStore.set(key("modlogs", jid), logs);
}
function getModLogs(jid, limit = 10) { return jsonStore.get(key("modlogs", jid), []).slice(-limit).reverse(); }

function parseDuration(value) {
    const match = String(value || "").trim().match(/^(\d+)\s*(s|m|min|h|d)?$/i);
    if (!match) return 0;
    const amount = Number(match[1]);
    const unit = (match[2] || "s").toLowerCase();
    return amount * (unit === "m" || unit === "min" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 1);
}

async function canModerate(sender, jid, sock) { return isOwner(sender) || await isAdmin(sender, jid, sock); }
async function warningRows(jid, members) {
    const rows = [];
    for (const member of members) {
        const count = await getWarnings(member, jid);
        if (count > 0) rows.push({ member, count });
    }
    return rows.sort((a, b) => b.count - a.count);
}

module.exports = {
    key, getTarget, getGroupStats, recordMessage, recordParticipantEvent,
    getSlowMode, setSlowMode, getWarningLimit, setWarningLimit,
    addModLog, getModLogs, parseDuration, canModerate, warningRows
};
