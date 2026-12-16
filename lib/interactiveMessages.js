"use strict";

const botContext = require("./botContext");
const ACTION_BUTTONS_INSTALLED = Symbol.for("firebox.actionButtonsInstalled");
const DEFAULT_COMMAND_BUTTON_RELAY_TIMEOUT_MS = 10000;

const WEBSITE_URL = "https://spiritedbotv5.firebox.live";
const CHANNEL_URL = "https://whatsapp.com/channel/0029Vb8elJp77qVJlCeiNX26";

function getBotPhoneNumber(sock) {
    const identities = [sock?.user?.id, sock?.authState?.creds?.me?.id, sock?.myJid, global.myJid]
        .filter(identity => identity && !String(identity).endsWith("@lid"));
    const identity = identities[0] || "";
    return String(identity).split(":")[0].split("@")[0].replace(/\D/g, "");
}

function commandActionButtons(sock) {
    const phoneNumber = getBotPhoneNumber(sock);
    const menuUrl = phoneNumber
        ? `https://wa.me/${phoneNumber}?text=${encodeURIComponent(".menu")}`
        : `https://wa.me/?text=${encodeURIComponent(".menu")}`;
    return [
        { name: "cta_url", buttonParamsJson: JSON.stringify({ display_text: "Website", url: WEBSITE_URL }) },
        { name: "cta_url", buttonParamsJson: JSON.stringify({ display_text: "Channel", url: CHANNEL_URL }) },
        { name: "cta_url", buttonParamsJson: JSON.stringify({ display_text: "Menu", url: menuUrl }) },
    ];
}

async function sendCommandActionMessage(sock, jid, text, options = {}) {
    return sendInteractiveMessage(sock, jid, {
        text: String(text || ""),
        footer: "Firebox Bot",
        interactiveButtons: commandActionButtons(sock),
    }, options);
}

/** Add the action row only while command-handler work is running in this ALS context. */
function installCommandReplyButtons(sock) {
    if (!sock || typeof sock.sendMessage !== "function" || sock[ACTION_BUTTONS_INSTALLED]) return;
    const originalSendMessage = sock.sendMessage;
    Object.defineProperty(sock, ACTION_BUTTONS_INSTALLED, { value: true, configurable: false });

    sock.sendMessage = async function (jid, content, options, ...rest) {
        const active = botContext.getStore()?.withCommandActionButtons === true;
        if (!active || !content || typeof content !== "object") {
            return originalSendMessage.call(this, jid, content, options, ...rest);
        }

        const keys = Object.keys(content);
        const controlMessage = ["delete", "react", "edit", "listReply", "buttonReply", "nativeFlowResponse", "disappearingMessagesInChat"].some(key => key in content);
        if (controlMessage) return originalSendMessage.call(this, jid, content, options, ...rest);

        const mediaKeys = ["image", "video", "audio", "document", "sticker", "location", "contacts", "product", "album", "event", "ptv", "groupInvite", "requestPhoneNumber", "sharePhoneNumber"];
        const hasMedia = mediaKeys.some(key => key in content);
        if (!hasMedia && typeof content.text === "string" && keys.every(key => ["text", "mentions", "mentionAll", "linkPreview"].includes(key))) {
            try {
                return await sendCommandActionMessage(this, jid, content.text, { ...(options || {}), mentions: content.mentions });
        } catch (error) {
            console.error("⚠️ Action buttons failed; delivering the original text reply:", error.message);
            return originalSendMessage.call(this, jid, content, options, ...rest);
            }
        }

        if (hasMedia && ["image", "video", "audio", "document"].some(key => key in content)) {
            try {
                return await sendCommandMediaWithActionButtons(this, jid, content, options || {});
            } catch (error) {
                console.error("⚠️ Inline media buttons failed; delivering the original media without a separate follow-up:", error.message);
                return originalSendMessage.call(this, jid, content, options, ...rest);
            }
        }

        // WhatsApp does not support native-flow action buttons on every message
        // type. Send unsupported media normally; never create a second message
        // solely to attach the action buttons.
        return originalSendMessage.call(this, jid, content, options, ...rest);
    };
}

async function sendCommandMediaWithActionButtons(sock, jid, content, options = {}) {
    const { prepareWAMessageMedia } = require("@whiskeysockets/baileys");
    const mediaKey = ["image", "video", "audio", "document"].find(key => key in content);
    const mediaOptions = { [mediaKey]: content[mediaKey] };
    if (content.mimetype) mediaOptions.mimetype = content.mimetype;
    if (content.fileName) mediaOptions.fileName = content.fileName;
    if (content.ptt !== undefined) mediaOptions.ptt = content.ptt;
    if (content.seconds !== undefined) mediaOptions.seconds = content.seconds;
    if (content.gifPlayback !== undefined) mediaOptions.gifPlayback = content.gifPlayback;

    if (typeof sock.waUploadToServer !== "function") {
        throw new Error("Socket media upload function is unavailable");
    }
    const preparedMedia = await prepareWAMessageMedia(mediaOptions, {
        upload: sock.waUploadToServer.bind(sock),
    });
    const mediaMessage = preparedMedia[`${mediaKey}Message`];
    if (!mediaMessage) throw new Error(`Failed to prepare ${mediaKey} message`);

    const caption = String(content.caption || content.text || "");
    const mediaPayload = {
        text: caption,
        footer: "Firebox Bot",
        interactiveButtons: commandActionButtons(sock),
    };
    if (mediaKey === "audio") {
        mediaPayload.audioMessage = mediaMessage;
    } else {
        mediaPayload.header = {
            hasMediaAttachment: true,
            [`${mediaKey}Message`]: mediaMessage,
            title: mediaKey === "document" ? (content.fileName || "") : undefined,
        };
    }
    return sendInteractiveMessage(sock, jid, mediaPayload, options);
}

/**
 * Build the WhatsApp business metadata that identifies a relayed native-flow
 * message. The installed Itsukichan fork exposes relayMessage(additionalNodes)
 * and the protobuf types, but does not add these nodes automatically.
 */
function nativeFlowBizNode(buttons = []) {
    const firstButtonName = buttons[0]?.name;
    const nativeFlowName = firstButtonName || "mixed";
    return {
        tag: "biz",
        attrs: {},
        content: [{
            tag: "interactive",
            attrs: { type: "native_flow", v: "1" },
            content: [{
                tag: "native_flow",
                attrs: { name: nativeFlowName },
            }],
        }],
    };
}

/**
 * Send a native-flow message using the Itsukichan Baileys fork's protobuf and
 * relay APIs. `interactiveButtons` is our local builder format, not a
 * sendMessage() option supported by this installed version of the fork.
 */
async function sendInteractiveMessage(sock, jid, payload, options = {}) {
        const { proto, generateWAMessageFromContent } = require("@whiskeysockets/baileys");
    const buttons = (payload.interactiveButtons || []).map(item => ({
        name: item.name,
        buttonParamsJson: typeof item.buttonParamsJson === "string"
            ? item.buttonParamsJson
            : JSON.stringify(item.buttonParamsJson || {}),
    }));
    const hasQuotedContent = options.quoted && options.quoted.key && options.quoted.message &&
        Object.keys(options.quoted.message).length > 0;

    const content = {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
        },
        interactiveMessage: proto.Message.InteractiveMessage.create({
            body: proto.Message.InteractiveMessage.Body.create({ text: payload.text || "" }),
            header: payload.header
                ? proto.Message.InteractiveMessage.Header.create(payload.header)
                : undefined,
            footer: payload.footer || payload.audioMessage
                ? proto.Message.InteractiveMessage.Footer.create({
                    text: payload.footer,
                    audioMessage: payload.audioMessage,
                    hasMediaAttachment: Boolean(payload.audioMessage),
                })
                : undefined,
            nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                buttons,
                messageVersion: 1,
            }),
        }),
    };

    const message = generateWAMessageFromContent(jid, content, {
        quoted: hasQuotedContent ? options.quoted : undefined,
        userJid: sock.user?.id || sock.authState?.creds?.me?.id || global.myJid,
    });

    const configuredTimeout = Number(process.env.FIREBOX_BUTTON_RELAY_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : DEFAULT_COMMAND_BUTTON_RELAY_TIMEOUT_MS;
    let timeoutHandle;
    console.log(`[${message.key.id}] Action-button relay started (timeout=${timeoutMs}ms).`);
    try {
        await Promise.race([
            Promise.resolve().then(() => sock.relayMessage(jid, message.message, {
                messageId: message.key.id,
                additionalNodes: [nativeFlowBizNode(buttons)],
            })),
            new Promise((_, reject) => {
                timeoutHandle = setTimeout(() => reject(new Error(`Action-button relay timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
        console.log(`[${message.key.id}] Action-button relay completed.`);
    } catch (error) {
        console.error(`[${message.key.id}] Action-button relay failed:`, error.message);
        throw error;
    } finally {
        clearTimeout(timeoutHandle);
    }
    return message;
}

function button(id, displayText) {
    return { buttonId: id, buttonText: { displayText }, type: 1 };
}

function standardButtons(text, buttons, options = {}) {
    return {
        text,
        footer: options.footer,
        buttons: buttons.slice(0, 3).map(item => button(item.id, item.text)),
    };
}

function listMessage(text, buttonText, sections, options = {}) {
    return {
        text,
        footer: options.footer,
        title: options.title,
        buttonText,
        sections,
    };
}

function quickReply(text, replies, options = {}) {
    return {
        text,
        footer: options.footer,
        interactiveButtons: replies.map(item => ({
            name: "quick_reply",
            buttonParamsJson: JSON.stringify({
                display_text: item.text,
                id: item.id,
            }),
        })),
    };
}

function urlButton(text, label, url, options = {}) {
    return {
        text,
        footer: options.footer,
        interactiveButtons: [{
            name: "cta_url",
            buttonParamsJson: JSON.stringify({ display_text: label, url }),
        }],
    };
}

function callButton(text, label, phoneNumber, options = {}) {
    return {
        text,
        footer: options.footer,
        interactiveButtons: [{
            name: "cta_call",
            buttonParamsJson: JSON.stringify({ display_text: label, phone_number: phoneNumber }),
        }],
    };
}

function copyButton(text, label, copyCode, options = {}) {
    return {
        text,
        footer: options.footer,
        interactiveButtons: [{
            name: "cta_copy",
            buttonParamsJson: JSON.stringify({ display_text: label, copy_code: copyCode }),
        }],
    };
}

function cardMessage(text, cards, options = {}) {
    return {
        text,
        footer: options.footer,
        cards: cards.map(card => ({
            title: card.title,
            body: card.body || card.text || "",
            footer: card.footer || "",
            buttons: (card.buttons || []).map(item => ({
                name: item.name || "quick_reply",
                buttonParamsJson: JSON.stringify(item.params || { display_text: item.text, id: item.id }),
            })),
        })),
    };
}

function nativeFlow(text, flowButtons, options = {}) {
    return {
        text,
        footer: options.footer,
        interactiveButtons: flowButtons.map(item => ({
            name: item.name,
            buttonParamsJson: typeof item.buttonParamsJson === "string"
                ? item.buttonParamsJson
                : (typeof item.params === "string" ? item.params : JSON.stringify(item.params || {})),
        })),
    };
}

module.exports = {
    button,
    standardButtons,
    listMessage,
    quickReply,
    urlButton,
    callButton,
    copyButton,
    cardMessage,
    nativeFlow,
    nativeFlowBizNode,
    commandActionButtons,
    sendCommandActionMessage,
    installCommandReplyButtons,
    sendInteractiveMessage,
};
