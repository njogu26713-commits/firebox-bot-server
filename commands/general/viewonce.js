const fs = require("node:fs/promises");
const { downloadContentFromMessage, normalizeMessageContent } = require("@whiskeysockets/baileys");
const { getMessage } = require("../../firebox/messageModel");

function extractQuotedMedia(content) {
    let current = content;
    for (let depth = 0; current && depth < 6; depth += 1) {
        const normalized = normalizeMessageContent(current);
        if (normalized && normalized !== current) {
            current = normalized;
            continue;
        }
        if (current.imageMessage || current.videoMessage) return current;
        const wrapper = current.ephemeralMessage
            || current.viewOnceMessage
            || current.viewOnceMessageV2
            || current.viewOnceMessageV2Extension
            || current.documentWithCaptionMessage;
        if (!wrapper) return current;
        current = wrapper.message || wrapper;
    }
    return current || {};
}

async function downloadQuotedMedia(media, type) {
    if (!media?.mediaKey || (!media.url && !media.directPath)) {
        throw new Error("WhatsApp did not include a downloadable media URL for this quoted message.");
    }
    const stream = await downloadContentFromMessage(media, type, {});
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error("WhatsApp returned an empty media file.");
    return buffer;
}

async function loadSavedViewOnce(stanzaId) {
    if (!stanzaId) return null;
    const saved = await getMessage(stanzaId);
    if (!saved?.mediaPath) return null;
    try {
        const buffer = await fs.readFile(saved.mediaPath);
        if (!buffer.length) return null;
        const content = extractQuotedMedia(saved.content);
        const imageMsg = content.imageMessage;
        const videoMsg = content.videoMessage;
        if (imageMsg) return { type: "image", buffer, caption: imageMsg.caption || "" };
        if (videoMsg) return { type: "video", buffer, caption: videoMsg.caption || "" };
        return null;
    } catch {
        return null;
    }
}

module.exports = {
    name: "viewonceopen",
    aliases: ["viewonce", "vv"],
    description: "Reveal a view-once image or video (Reply to the message)",
    category: "general",
    execute: async (ctx) => {
        const { sock, jid, msg: message } = ctx;

        try {
            const contextInfo = message.message?.extendedTextMessage?.contextInfo;
            const quoted = contextInfo?.quotedMessage;
            if (!quoted) {
                return await sock.sendMessage(jid, { text: "❌ Please reply to a view-once message." }, { quoted: message });
            }

            // The full incoming message may already have been downloaded and cached by
            // saveMessage. This also recovers media whose quoted copy has no directPath.
            let media = await loadSavedViewOnce(contextInfo.stanzaId);
            if (!media) {
                const mediaContent = extractQuotedMedia(quoted);
                const imageMsg = mediaContent.imageMessage;
                const videoMsg = mediaContent.videoMessage;
                if (imageMsg) {
                    media = { type: "image", buffer: await downloadQuotedMedia(imageMsg, "image"), caption: imageMsg.caption || "" };
                } else if (videoMsg) {
                    media = { type: "video", buffer: await downloadQuotedMedia(videoMsg, "video"), caption: videoMsg.caption || "" };
                }
            }

            if (!media) {
                return await sock.sendMessage(jid, { text: "❌ I couldn’t find downloadable view-once image/video data for that message. Reply directly to the original media and try again." }, { quoted: message });
            }

            const payload = media.type === "image"
                ? { image: media.buffer, caption: media.caption }
                : { video: media.buffer, caption: media.caption };
            await sock.sendMessage(jid, payload, { quoted: message });
        } catch (err) {
            console.error("❌ ViewOnce Error:", err);
            const text = /downloadable media URL|No valid media URL|mediaKey/i.test(err.message)
                ? "⚠️ WhatsApp’s quoted copy has no downloadable media metadata, and I couldn’t recover a saved copy. Please make sure Firebox received the original message, then reply directly to it with .vv."
                : `⚠️ Could not recover that view-once media: ${err.message}`;
            await sock.sendMessage(jid, { text }, { quoted: message });
        }
    },
    extractQuotedMedia,
};
