const jsonStore = require("../../firebox/jsonStore");
const { clearWarnings } = require("../../database/warnings");
const {
    getTarget, getGroupStats, getSlowMode, setSlowMode, getWarningLimit, setWarningLimit,
    addModLog, getModLogs, parseDuration, warningRows
} = require("../../lib/groupModeration");

const toggle = (name, setting, description) => ({
    name, description, category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, args, msg }) {
        const action = String(args[0] || "").toLowerCase();
        if (!["on", "off", "enable", "disable"].includes(action)) {
            const current = jsonStore.get(`${setting}_${jid}`, false);
            return sock.sendMessage(jid, { text: `⚙️ *${name}*: ${current ? "ON" : "OFF"}\nUsage: .${name} on/off` }, { quoted: msg });
        }
        const enabled = action === "on" || action === "enable";
        jsonStore.set(`${setting}_${jid}`, enabled);
        addModLog(jid, { action: name, by: msg?.key?.participant || msg?.key?.remoteJid, detail: enabled ? "enabled" : "disabled" });
        return sock.sendMessage(jid, { text: `✅ *${name}* is now ${enabled ? "ON" : "OFF"}.` }, { quoted: msg });
    }
});

const lockdown = {
    name: "lockdown", description: "Temporarily restrict group activity.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, args, msg }) {
        const duration = parseDuration(args[0] || "30m") || 1800;
        await sock.groupSettingUpdate(jid, "announcement");
        jsonStore.set(`lockdown_${jid}`, { enabled: true, until: Date.now() + duration * 1000 });
        addModLog(jid, { action: "lockdown", by: msg?.key?.participant || msg?.key?.remoteJid, detail: `${duration}s` });
        await sock.sendMessage(jid, { text: `🔒 *Lockdown enabled.* Only admins can send messages for ${duration}s.` }, { quoted: msg });
        setTimeout(async () => {
            const state = jsonStore.get(`lockdown_${jid}`);
            if (state?.until && state.until <= Date.now()) {
                await sock.groupSettingUpdate(jid, "not_announcement").catch(() => {});
                jsonStore.delete(`lockdown_${jid}`);
            }
        }, duration * 1000 + 1000).unref?.();
    }
};

const slowmode = {
    name: "slowmode", description: "Set message intervals.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, args, msg }) {
        if (!args[0] || args[0].toLowerCase() === "off") { setSlowMode(jid, 0); return sock.sendMessage(jid, { text: "✅ Slow mode disabled." }, { quoted: msg }); }
        const seconds = parseDuration(args[0]);
        if (!seconds || seconds < 2) return sock.sendMessage(jid, { text: "⚠️ Usage: `.slowmode 10s`, `.slowmode 1m`, or `.slowmode off`" }, { quoted: msg });
        setSlowMode(jid, seconds); addModLog(jid, { action: "slowmode", detail: `${seconds}s` });
        return sock.sendMessage(jid, { text: `🐢 Slow mode set to one message every ${seconds}s per member.` }, { quoted: msg });
    }
};

const slowmodeoff = { name: "slowmodeoff", aliases: ["slowoff"], description: "Disable slow mode.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, msg }) { setSlowMode(jid, 0); addModLog(jid, { action: "slowmodeoff" }); return sock.sendMessage(jid, { text: "✅ Slow mode disabled." }, { quoted: msg }); } };

const antitag = toggle("antitag", "antitag", "Prevent excessive tagging.");
const antiforward = toggle("antiforward", "antiforward", "Detect forwarded messages.");
const antibot = toggle("antibot", "antibot", "Detect unauthorized bots.");
const antiraid = toggle("antiraid", "antiraid", "Protect against mass joins.");

const setwarnlimit = {
    name: "setwarnlimit", description: "Configure warning limits.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, args, msg }) {
        const limit = Number(args[0]);
        if (!Number.isInteger(limit) || limit < 1 || limit > 20) return sock.sendMessage(jid, { text: "⚠️ Usage: `.setwarnlimit 1-20`" }, { quoted: msg });
        setWarningLimit(jid, limit); addModLog(jid, { action: "setwarnlimit", detail: String(limit) });
        return sock.sendMessage(jid, { text: `✅ Warning limit set to *${limit}*.` }, { quoted: msg });
    }
};

const warnlist = {
    name: "warnlist", aliases: ["warninglist"], description: "View group warnings.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, msg }) {
        const meta = await sock.groupMetadata(jid); const rows = await warningRows(jid, meta.participants.map(p => p.id));
        if (!rows.length) return sock.sendMessage(jid, { text: "✅ No active warnings in this group." }, { quoted: msg });
        return sock.sendMessage(jid, { text: `⚠️ *GROUP WARNING LIST* (limit ${getWarningLimit(jid)})\n\n${rows.map((r, i) => `${i + 1}. @${r.member.split("@")[0]} — ${r.count}`).join("\n")}`, mentions: rows.map(r => r.member) }, { quoted: msg });
    }
};

const clearallwarns = {
    name: "clearallwarns", aliases: ["clearwarns"], description: "Clear group warnings.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, msg }) {
        const meta = await sock.groupMetadata(jid); const rows = await warningRows(jid, meta.participants.map(p => p.id));
        await Promise.all(rows.map(r => clearWarnings(r.member, jid))); addModLog(jid, { action: "clearallwarns", detail: `${rows.length} members` });
        return sock.sendMessage(jid, { text: `✅ Cleared warnings for ${rows.length} member(s).` }, { quoted: msg });
    }
};

const reject = { name: "reject", description: "Reject pending members.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, msg }) {
        try { const requests = await sock.groupRequestParticipantsList(jid); if (!requests?.length) return sock.sendMessage(jid, { text: "✅ No pending join requests." }, { quoted: msg }); const ids = requests.map(r => r.jid); await sock.groupRequestParticipantsUpdate(jid, ids, "reject"); return sock.sendMessage(jid, { text: `✅ Rejected ${ids.length} pending request(s).` }, { quoted: msg }); }
        catch (error) { return sock.sendMessage(jid, { text: `❌ Could not reject requests: ${error.message}` }, { quoted: msg }); }
    }
};

const staff = { name: "staff", description: "Display group moderation team.", category: "group", groupOnly: true,
    async execute({ sock, jid, msg }) { const meta = await sock.groupMetadata(jid); const admins = meta.participants.filter(p => p.admin).map(p => p.id); return sock.sendMessage(jid, { text: `🛡️ *GROUP STAFF*\n\n${admins.map((a, i) => `${i + 1}. @${a.split("@")[0]}`).join("\n") || "No admins found."}`, mentions: admins }, { quoted: msg }); }
};

const modlogs = { name: "modlogs", aliases: ["moderationlogs"], description: "View moderation history.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, args, msg }) { const logs = getModLogs(jid, Math.min(Number(args[0]) || 10, 30)); if (!logs.length) return sock.sendMessage(jid, { text: "🧾 No moderation actions recorded yet." }, { quoted: msg }); return sock.sendMessage(jid, { text: `🧾 *MODERATION LOGS*\n\n${logs.map(l => `• ${new Date(l.at).toLocaleString()} — *${l.action}*${l.detail ? ` (${l.detail})` : ""}`).join("\n")}` }, { quoted: msg }); }
};

const unrestrict = { name: "unrestrict", description: "Restore restricted permissions.", category: "admin", adminOnly: true, groupOnly: true,
    async execute({ sock, jid, msg }) { await sock.groupSettingUpdate(jid, "not_announcement").catch(() => {}); await sock.groupSettingUpdate(jid, "unlocked").catch(() => {}); jsonStore.delete(`lockdown_${jid}`); return sock.sendMessage(jid, { text: "✅ Group restrictions restored; members can send messages again." }, { quoted: msg }); }
};

function statsText(stats) { return `📊 *GROUP STATISTICS*\n\n💬 Messages: ${stats.total || 0}\n👥 Tracked members: ${Object.keys(stats.members || {}).length}\n📈 Joins: ${stats.joins || 0}\n📉 Leaves: ${stats.leaves || 0}`; }
const groupstats = { name: "groupstats", description: "Display group statistics.", category: "admin", adminOnly: true, groupOnly: true, async execute({ sock, jid, msg }) { return sock.sendMessage(jid, { text: statsText(getGroupStats(jid)) }, { quoted: msg }); } };
const messagecount = { name: "messagecount", description: "Display message counts.", category: "admin", adminOnly: true, groupOnly: true, async execute({ sock, jid, msg }) { return sock.sendMessage(jid, { text: `💬 This group has recorded *${getGroupStats(jid).total || 0}* messages.` }, { quoted: msg }); } };
const activityreport = { name: "activityreport", aliases: ["activityreport"], description: "Generate group activity reports.", category: "admin", adminOnly: true, groupOnly: true, async execute({ sock, jid, msg }) { const members = Object.entries(getGroupStats(jid).members || {}).sort((a, b) => b[1] - a[1]).slice(0, 10); return sock.sendMessage(jid, { text: `📈 *ACTIVITY REPORT*\n\n${members.map((m, i) => `${i + 1}. @${m[0].split("@")[0]} — ${m[1]} messages`).join("\n") || "No message data yet."}`, mentions: members.map(m => m[0]) }, { quoted: msg }); } };
const userstats = { name: "userstats", description: "Display member statistics.", category: "admin", adminOnly: true, groupOnly: true, async execute({ sock, jid, args, msg }) { const target = getTarget(msg, args); if (!target) return sock.sendMessage(jid, { text: "⚠️ Mention or reply to a member." }, { quoted: msg }); const count = getGroupStats(jid).members?.[target] || 0; return sock.sendMessage(jid, { text: `👤 @${target.split("@")[0]} has sent *${count}* recorded messages in this group.`, mentions: [target] }, { quoted: msg }); } };
const growth = { name: "growth", description: "Display group growth statistics.", category: "admin", adminOnly: true, groupOnly: true, async execute({ sock, jid, msg }) { const s = getGroupStats(jid); const meta = await sock.groupMetadata(jid); return sock.sendMessage(jid, { text: `📈 *GROUP GROWTH*\n\n👥 Current members: ${meta.participants.length}\n➕ Recorded joins: ${s.joins || 0}\n➖ Recorded leaves: ${s.leaves || 0}\n💬 Recorded messages: ${s.total || 0}` }, { quoted: msg }); } };

module.exports = { lockdown, slowmode, slowmodeoff, antiforward, antitag, antibot, antiraid, setwarnlimit, warnlist, clearallwarns, reject, staff, modlogs, unrestrict, groupstats, messagecount, activityreport, userstats, growth };
