const test = require("node:test");
const assert = require("node:assert/strict");
const { createStatusEventDeduper, isStatusReactionEvent } = require("../lib/statusEventDeduper");

test("status reaction messages are classified separately from actual status posts", () => {
    assert.equal(isStatusReactionEvent({ message: { reactionMessage: { text: "❤️" } } }), true);
    assert.equal(isStatusReactionEvent({ message: { imageMessage: {} } }), false);
    assert.equal(isStatusReactionEvent({ message: { conversation: "A status" } }), false);
});

test("status event deduper suppresses repeated message IDs from the same participant", () => {
    const isDuplicate = createStatusEventDeduper();
    const message = { key: { id: "status-1", participant: "254700000001@s.whatsapp.net" } };

    assert.equal(isDuplicate(message, 1000), false);
    assert.equal(isDuplicate(message, 2000), true);
    assert.equal(isDuplicate({ key: { ...message.key, participant: "254700000002@s.whatsapp.net" } }, 2000), false);
    assert.equal(isDuplicate({ key: { id: "status-2", participant: message.key.participant } }, 2000), false);
});

test("status event deduper allows expired and unidentified events without retaining them", () => {
    const isDuplicate = createStatusEventDeduper({ ttlMs: 10, maxEntries: 2 });
    const message = { key: { id: "status-1", participant: "sender" } };

    assert.equal(isDuplicate(message, 0), false);
    assert.equal(isDuplicate(message, 9), true);
    assert.equal(isDuplicate(message, 10), false);
    assert.equal(isDuplicate({ key: { participant: "sender" } }, 11), false);
});
