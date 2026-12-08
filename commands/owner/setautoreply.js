const { updateSettings } = require("../../lib/settings");

module.exports = {
    name: "setautoreply",
    aliases: ["autoreplytext"],
    description: "Create custom automatic replies",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const text = args.join(" ").trim();
        if (!text) return sock.sendMessage(jid, { text: "Usage: `.setautoreply <message>`" }, { quoted: msg });
        await updateSettings({ autoReply: true, autoReplyText: text });
        return sock.sendMessage(jid, { text: `✅ Auto-reply saved and enabled:\n\n${text}` }, { quoted: msg });
    }
};
