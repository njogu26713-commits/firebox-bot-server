const { getSettings, updateSettings } = require("../../lib/settings");

module.exports = {
    name: "autosticker",
    aliases: ["stickerauto"],
    description: "Automatically convert images to stickers",
    category: "owner",
    isOwnerOnly: true,
    async execute({ sock, jid, args, msg }) {
        const action = args[0]?.toLowerCase();
        if (!["on", "off"].includes(action)) return sock.sendMessage(jid, { text: `🖼️ Auto-sticker is *${getSettings().autoSticker ? "ON" : "OFF"}*.\nUsage: \.autosticker on/off` }, { quoted: msg });
        await updateSettings({ autoSticker: action === "on" });
        return sock.sendMessage(jid, { text: `✅ Automatic stickers are now *${action.toUpperCase()}*.` }, { quoted: msg });
    }
};
