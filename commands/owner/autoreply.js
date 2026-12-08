const { getSettings, updateSettings } = require("../../lib/settings");

module.exports = {
    name: "autoreply",
    aliases: ["autoreplydm"],
    description: "Configure automatic replies",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const action = args[0]?.toLowerCase();
        if (!action) {
            const s = getSettings();
            return sock.sendMessage(jid, { text: `🤖 *Auto-reply:* ${s.autoReply ? "ON" : "OFF"}\n💬 *Message:* ${s.autoReplyText || "Thanks for your message!"}\n\nUse \.autoreply on/off` }, { quoted: msg });
        }
        if (!["on", "off"].includes(action)) return sock.sendMessage(jid, { text: "Usage: `.autoreply on` or `.autoreply off`" }, { quoted: msg });
        await updateSettings({ autoReply: action === "on" });
        return sock.sendMessage(jid, { text: `✅ Automatic replies are now *${action.toUpperCase()}*.` }, { quoted: msg });
    }
};
