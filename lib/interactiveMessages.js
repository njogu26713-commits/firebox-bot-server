"use strict";

/**
 * The Itsukichan fork exposes native-flow protobuf types, but its
 * generateWAMessageContent() does not recognize the convenience
 * `interactiveButtons` property. Keep the builders below convenient and use
 * this sender to convert them into a real InteractiveMessage on the wire.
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

    const message = generateWAMessageFromContent(jid, {
        viewOnceMessage: {
            message: {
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
                    }),
                }),
            },
        },
    }, {
        quoted: hasQuotedContent ? options.quoted : undefined,
        userJid: sock.user?.id || sock.authState?.creds?.me?.id || global.myJid,
    });

    await sock.relayMessage(jid, message.message, { messageId: message.key.id });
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
    sendInteractiveMessage,
};
