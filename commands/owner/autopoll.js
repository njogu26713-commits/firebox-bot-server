const { getSettings, updateSettings } = require("../../lib/settings");

module.exports = {
    name: "autopoll",
    aliases: ["pollauto"],
    description: "Schedule group polls",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const action = args[0]?.toLowerCase();
        if (!["on", "off"].includes(action)) return sock.sendMessage(jid, { text: `📊 Auto-polls are *${getSettings().autoPoll ? "ON" : "OFF"}*.\nUsage: \.autopoll on/off` }, { quoted: msg });
        await updateSettings({ autoPoll: action === "on" });
        return sock.sendMessage(jid, { text: `✅ Automatic polls are now *${action.toUpperCase()}*.` }, { quoted: msg });
    }
};
