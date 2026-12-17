const assert = require("node:assert/strict");
const test = require("node:test");
const { extractQuotedMedia } = require("../commands/general/viewonce");

test("view-once media extraction unwraps V2 extension messages", () => {
    const imageMessage = { mediaKey: Buffer.from("key"), directPath: "/media/image", mimetype: "image/jpeg" };
    const extracted = extractQuotedMedia({
        viewOnceMessageV2Extension: { message: { imageMessage } }
    });
    assert.equal(extracted.imageMessage, imageMessage);
});

test("view-once media extraction unwraps nested ephemeral and view-once wrappers", () => {
    const videoMessage = { mediaKey: Buffer.from("key"), directPath: "/media/video", mimetype: "video/mp4" };
    const extracted = extractQuotedMedia({
        ephemeralMessage: {
            message: {
                viewOnceMessageV2: { message: { videoMessage } }
            }
        }
    });
    assert.equal(extracted.videoMessage, videoMessage);
});

test("view-once media extraction returns a normal unwrapped media message", () => {
    const imageMessage = { mediaKey: Buffer.from("key"), directPath: "/media/image" };
    assert.equal(extractQuotedMedia({ imageMessage }).imageMessage, imageMessage);
});
