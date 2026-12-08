const { getSettings, updateSettings } = require("../../lib/settings");

module.exports = {
    name: "autodownload",
    aliases: ["downloadauto"],
    description: "Configure automatic media downloads",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const action = args[0]?.toLowerCase();
        if (!["on", "off"].includes(action)) return sock.sendMessage(jid, { text: `📥 Auto-download is *${getSettings().autoDownload ? "ON" : "OFF"}*.\nUsage: \.autodownload on/off` }, { quoted: msg });
        await updateSettings({ autoDownload: action === "on" });
        return sock.sendMessage(jid, { text: `✅ Automatic media downloads are now *${action.toUpperCase()}*.` }, { quoted: msg });
    }
};
