const scheduler = require("../../lib/messageScheduler");

function durationMs(value) {
    const match = String(value || "").match(/^(\d+)(s|m|h|d)$/i);
    if (!match) return 0;
    return Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2].toLowerCase()]);
}

module.exports = {
    name: "schedulemsg",
    aliases: ["scheduledmsg"],
    description: "Schedule WhatsApp messages",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const delay = durationMs(args[0]);
        const text = args.slice(1).join(" ").trim();
        if (!delay || !text) return sock.sendMessage(jid, { text: "Usage: `.schedulemsg <duration> <message>`\nExample: `.schedulemsg 10m Meeting starts soon`" }, { quoted: msg });
        const job = scheduler.schedule(sock, jid, delay, text);
        return sock.sendMessage(jid, { text: `✅ Message scheduled.\n🆔 ID: ${job.id}\n⏰ ${new Date(job.runAt).toLocaleString()}` }, { quoted: msg });
    }
};
