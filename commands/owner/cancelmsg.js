const scheduler = require("../../lib/messageScheduler");

module.exports = {
    name: "cancelmsg",
    aliases: ["cancelscheduled"],
    description: "Cancel scheduled messages",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const id = args[0];
        if (!id) return sock.sendMessage(jid, { text: "Usage: `.cancelmsg <job-id>`" }, { quoted: msg });
        const cancelled = scheduler.cancel(id);
        return sock.sendMessage(jid, { text: cancelled ? `✅ Scheduled message ${id} cancelled.` : `❌ No scheduled message found with ID ${id}.` }, { quoted: msg });
    }
};
