"use strict";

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
};
