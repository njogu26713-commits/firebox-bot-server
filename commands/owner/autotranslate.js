const { getSettings, updateSettings } = require("../../lib/settings");

module.exports = {
    name: "autotranslate",
    aliases: ["translateauto"],
    description: "Automatically translate messages",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const action = args[0]?.toLowerCase();
        if (!["on", "off"].includes(action)) return sock.sendMessage(jid, { text: `🌐 Auto-translate is *${getSettings().autoTranslate ? "ON" : "OFF"}*.\nUsage: \.autotranslate on/off` }, { quoted: msg });
        await updateSettings({ autoTranslate: action === "on" });
        return sock.sendMessage(jid, { text: `✅ Automatic translation is now *${action.toUpperCase()}*.` }, { quoted: msg });
    }
};
