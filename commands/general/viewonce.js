const { downloadContentFromMessage, normalizeMessageContent } = require("@whiskeysockets/baileys");

async function downloadQuotedMedia(media, type) {
    // Download the normalized image/video node itself. Passing the outer
    // view-once wrapper to downloadMediaMessage can make Baileys miss the
    // media directPath and throw "No valid media URL or directPath".
    const stream = await downloadContentFromMessage(media, type, {});
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

module.exports = {
    name: "viewonceopen",
    aliases: ["viewonce", "vv"],
    description: "Reveal a view-once image or video (Reply to the message)",
    category: "general",
    execute: async (ctx) => {
        const { sock, jid, msg: message } = ctx;

        try {
            console.log("🔍 ViewOnce Debug: Processing command...");
            const quoted = message.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            if (!quoted) {
                return await sock.sendMessage(jid, { text: "❌ Please reply to a view-once message." }, { quoted: message });
            }

            // Normalize view-once/ephemeral/document-with-caption wrappers so
            // the media node retains its directPath and mediaKey.
            const mediaContent = normalizeMessageContent(quoted) || quoted;
            const imageMsg = mediaContent.imageMessage;
            const videoMsg = mediaContent.videoMessage;

            if (imageMsg) {
                console.log("📸 Found Image Message");
                const buffer = await downloadQuotedMedia(imageMsg, "image");
                await sock.sendMessage(jid, { image: buffer, caption: imageMsg.caption || "" }, { quoted: message });
            } else if (videoMsg) {
                console.log("🎥 Found Video Message");
                const buffer = await downloadQuotedMedia(videoMsg, "video");
                await sock.sendMessage(jid, { video: buffer, caption: videoMsg.caption || "" }, { quoted: message });
            } else {
                await sock.sendMessage(jid, { text: "❌ Please reply to a view-once image or video." }, { quoted: message });
            }
        } catch (err) {
            console.error("❌ ViewOnce Error:", err);
            await sock.sendMessage(jid, { text: `⚠️ Error: ${err.message}` }, { quoted: message });
        }
    }
};
