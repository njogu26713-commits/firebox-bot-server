const { getSettings, updateSettings } = require("../../lib/settings");

module.exports = {
    name: "autotag",
    aliases: ["tagauto"],
    description: "Automatically tag selected members",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const action = args[0]?.toLowerCase();
        if (!["on", "off"].includes(action)) return sock.sendMessage(jid, { text: `🏷️ Auto-tag is *${getSettings().autoTag ? "ON" : "OFF"}*.\nUsage: \.autotag on/off` }, { quoted: msg });
        await updateSettings({ autoTag: action === "on" });
        return sock.sendMessage(jid, { text: `✅ Automatic tagging is now *${action.toUpperCase()}*.` }, { quoted: msg });
    }
};
