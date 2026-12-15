"use strict";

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
            footer: payload.footer
                ? proto.Message.InteractiveMessage.Footer.create({ text: payload.footer })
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

    await sock.relayMessage(jid, message.message, {
        messageId: message.key.id,
        additionalNodes: [nativeFlowBizNode(buttons)],
    });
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
            buttonParamsJson: typeof item.params === "string" ? item.params : JSON.stringify(item.params || {}),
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
    sendInteractiveMessage,
};
