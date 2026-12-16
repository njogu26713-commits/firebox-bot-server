const test = require("node:test");
const assert = require("node:assert/strict");
const {
    commandActionButtons,
    installCommandReplyButtons,
    nativeFlow,
    nativeFlowBizNode,
    quickReply,
} = require("../lib/interactiveMessages");
const botContext = require("../lib/botContext");

test("native-flow relay metadata identifies the first button's flow", () => {
    const payload = quickReply("Menu", [{ id: ".menu general", text: "General" }]);
    const buttons = payload.interactiveButtons;
    const node = nativeFlowBizNode(buttons);

    assert.deepEqual(node, {
        tag: "biz",
        attrs: {},
        content: [{
            tag: "interactive",
            attrs: { type: "native_flow", v: "1" },
            content: [{ tag: "native_flow", attrs: { name: "quick_reply" } }],
        }],
    });
    assert.deepEqual(JSON.parse(buttons[0].buttonParamsJson), {
        display_text: "General",
        id: ".menu general",
    });
});

test("native-flow relay metadata uses mixed when the message has no buttons", () => {
    assert.equal(nativeFlowBizNode().content[0].content[0].attrs.name, "mixed");
});

test("the three command actions use the requested Website, Channel, and bot Menu URLs", () => {
    const buttons = commandActionButtons({ myJid: "254769564723:8@s.whatsapp.net" });
    assert.equal(buttons.length, 3);
    assert.deepEqual(buttons.map(button => button.name), ["cta_url", "cta_url", "cta_url"]);
    assert.deepEqual(buttons.map(button => JSON.parse(button.buttonParamsJson)), [
        { display_text: "Website", url: "https://spiritedbotv5.firebox.live" },
        { display_text: "Channel", url: "https://whatsapp.com/channel/0029Vb8elJp77qVJlCeiNX26" },
        { display_text: "Menu", url: "https://wa.me/254769564723?text=.menu" },
    ]);
});

test("nativeFlow builder preserves prepared buttonParamsJson", () => {
    const preparedButtons = commandActionButtons({ myJid: "254769564723@s.whatsapp.net" });
    const message = nativeFlow("Reply", preparedButtons);
    assert.deepEqual(message.interactiveButtons, preparedButtons);
});

test("command-scoped text replies become native-flow messages with three buttons", async () => {
    let originalSendCount = 0;
    let relayedMessage;
    const sock = {
        user: { id: "254769564723:2@s.whatsapp.net" },
        sendMessage: async () => { originalSendCount++; return { key: { id: "plain" } }; },
        relayMessage: async (_jid, message, options) => { relayedMessage = { message, options }; },
    };
    installCommandReplyButtons(sock);

    await botContext.run({ withCommandActionButtons: true }, () =>
        sock.sendMessage("254700000001@s.whatsapp.net", { text: "Command complete" }));

    assert.equal(originalSendCount, 0);
    assert.equal(relayedMessage.message.interactiveMessage.nativeFlowMessage.messageVersion, 1);
    assert.equal(relayedMessage.message.interactiveMessage.nativeFlowMessage.buttons.length, 3);
    assert.equal(relayedMessage.options.additionalNodes[0].content[0].attrs.type, "native_flow");
});

test("a timed-out command button relay falls back to the original plain-text reply", async () => {
    const previousTimeout = process.env.FIREBOX_BUTTON_RELAY_TIMEOUT_MS;
    process.env.FIREBOX_BUTTON_RELAY_TIMEOUT_MS = "15";
    let originalContent;
    const sock = {
        sendMessage: async (_jid, content) => {
            originalContent = content;
            return { key: { id: "plain-fallback" } };
        },
        relayMessage: async () => new Promise(() => {}),
    };
    installCommandReplyButtons(sock);

    try {
        await botContext.run({ withCommandActionButtons: true }, () =>
            sock.sendMessage("254700000001@s.whatsapp.net", { text: "Ping reply" }));
        assert.deepEqual(originalContent, { text: "Ping reply" });
    } finally {
        if (previousTimeout === undefined) delete process.env.FIREBOX_BUTTON_RELAY_TIMEOUT_MS;
        else process.env.FIREBOX_BUTTON_RELAY_TIMEOUT_MS = previousTimeout;
    }
});

test("unsupported command media is sent once without a separate button follow-up", async () => {
    const sentMessages = [];
    const sock = {
        sendMessage: async (_jid, content, options) => {
            sentMessages.push({ content, options });
            return { key: { id: "media-once" } };
        },
    };
    installCommandReplyButtons(sock);

    await botContext.run({ withCommandActionButtons: true }, () =>
        sock.sendMessage("254700000001@s.whatsapp.net", { sticker: Buffer.from("sticker") }));

    assert.equal(sentMessages.length, 1);
    assert.deepEqual(sentMessages[0].content, { sticker: Buffer.from("sticker") });
});
