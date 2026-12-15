const test = require("node:test");
const assert = require("node:assert/strict");
const { nativeFlowBizNode, quickReply } = require("../lib/interactiveMessages");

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
