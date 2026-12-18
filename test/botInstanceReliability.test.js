const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BotInstance = require("../saas/botInstance");
const { handleMessages } = require("../lib/commandHandler");

function createTempBot(userId = "reliability_test_user") {
    const bot = new BotInstance(userId);
    bot.sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "firebox-bot-test-"));
    return bot;
}

test("BotInstance dispatches live append and notify messages hours after botStartTime", async () => {
    const bot = createTempBot("append_hours_later");
    try {
        const nowSec = Math.floor(Date.now() / 1000);
        bot.botStartTime = nowSec - 7200; // connected 2 hours ago
        bot.status = "online";

        const dispatched = [];
        const mockSock = { myJid: "254700000000@s.whatsapp.net" };

        bot._handleMessagesUpsert(
            mockSock,
            {
                type: "append",
                messages: [
                    {
                        key: { id: "live-append-1", remoteJid: "254711111111@s.whatsapp.net" },
                        messageTimestamp: { low: nowSec - 1, high: 0, unsigned: true },
                        message: { conversation: ".ping" },
                    },
                    {
                        key: { id: "stale-append-2", remoteJid: "254711111111@s.whatsapp.net" },
                        messageTimestamp: nowSec - 300, // 5 minutes old -> genuinely stale
                        message: { conversation: ".ping" },
                    },
                    {
                        key: { id: "pre-connect-3", remoteJid: "254711111111@s.whatsapp.net" },
                        messageTimestamp: bot.botStartTime - 30,
                        message: { conversation: ".ping" },
                    },
                ],
            },
            {
                handleAutomation: async () => {
                    throw new Error("automation error must not block command dispatch");
                },
                handleMessages: async (_sock, payload) => {
                    dispatched.push(payload.messages[0].key.id);
                },
            }
        );

        await new Promise((r) => setImmediate(r));
        assert.deepEqual(dispatched, ["live-append-1"]);
    } finally {
        bot.stop();
        fs.rmSync(bot.sessionDir, { recursive: true, force: true });
    }
});

test("BotInstance watchdog flushes stuck event buffer and reconnects on failed ping", async () => {
    const bot = createTempBot("watchdog_reconnect");
    try {
        let flushed = false;
        let ended = false;
        let reconnectDelay = null;
        let pingCalls = 0;

        const mockSock = {
            ws: { isOpen: true, isClosed: false },
            ev: {
                isBuffering: () => true,
                flush: () => {
                    flushed = true;
                },
            },
            query: async () => {
                pingCalls++;
                throw new Error("Timed Out");
            },
            end: () => {
                ended = true;
            },
        };

        bot.sock = mockSock;
        bot.status = "online";
        bot._scheduleReconnect = (delayMs) => {
            reconnectDelay = delayMs;
        };

        await bot._runWatchdogCheck(mockSock);

        assert.equal(flushed, true);
        assert.equal(pingCalls, 1);
        assert.equal(ended, true);
        assert.equal(bot.sock, null);
        assert.equal(bot.status, "offline");
        assert.equal(reconnectDelay, 3000);
    } finally {
        bot.stop();
        fs.rmSync(bot.sessionDir, { recursive: true, force: true });
    }
});

test("BotInstance watchdog does not abort a socket still in connecting handshake", async () => {
    const bot = createTempBot("watchdog_connecting");
    try {
        let ended = false;
        const mockSock = {
            ws: { isOpen: false, isClosed: false, isConnecting: true },
            end: () => {
                ended = true;
            },
        };

        bot.sock = mockSock;
        bot.status = "connecting";
        bot.connectingStartedAt = Date.now() - 50000; // 50s in handshake

        await bot._runWatchdogCheck(mockSock);

        assert.equal(ended, false);
        assert.equal(bot.sock, mockSock);
        assert.equal(bot.status, "connecting");
    } finally {
        bot.stop();
        fs.rmSync(bot.sessionDir, { recursive: true, force: true });
    }
});

test("a stalled outbound send restarts the active socket without user action", () => {
    const bot = createTempBot("send_timeout_reconnect");
    try {
        let ended = false;
        let reconnectDelay = null;
        const sock = { end: () => { ended = true; } };
        bot.sock = sock;
        bot.status = "online";
        bot._scheduleReconnect = delayMs => { reconnectDelay = delayMs; };

        bot._recoverAfterSendTimeout(sock, "WhatsApp send timed out");

        assert.equal(ended, true);
        assert.equal(bot.sock, null);
        assert.equal(bot.status, "offline");
        assert.equal(reconnectDelay, 3000);
    } finally {
        bot.stop();
        fs.rmSync(bot.sessionDir, { recursive: true, force: true });
    }
});

test("a stale socket send timeout cannot restart a replacement connection", () => {
    const bot = createTempBot("stale_send_timeout");
    try {
        let ended = false;
        let reconnectScheduled = false;
        const oldSock = { end: () => { ended = true; } };
        bot.sock = { end: () => {} };
        bot.status = "online";
        bot._scheduleReconnect = () => { reconnectScheduled = true; };

        bot._recoverAfterSendTimeout(oldSock, "WhatsApp send timed out");

        assert.equal(ended, false);
        assert.equal(reconnectScheduled, false);
        assert.notEqual(bot.sock, null);
    } finally {
        bot.stop();
        fs.rmSync(bot.sessionDir, { recursive: true, force: true });
    }
});

test("handleMessages processes every command in a multi-message upsert batch", async () => {
    const sentTexts = [];
    const nowSec = Math.floor(Date.now() / 1000);
    const mockSock = {
        myJid: "254700000000@s.whatsapp.net",
        user: { id: "254700000000:1@s.whatsapp.net" },
        sendMessage: async (_jid, payload) => {
            sentTexts.push(payload.text || "");
            return { key: { id: `sent-${sentTexts.length}` } };
        },
    };

    await handleMessages(mockSock, {
        type: "notify",
        messages: [
            {
                key: { id: "batch-msg-1", remoteJid: "254799000001@lid", fromMe: false },
                messageTimestamp: nowSec,
                message: { conversation: ".ping" },
            },
            {
                key: { id: "batch-msg-2", remoteJid: "254799000002@s.whatsapp.net", fromMe: false },
                messageTimestamp: nowSec,
                message: { conversation: ".ping" },
            },
        ],
    });

    assert.equal(sentTexts.length, 4);
    assert.equal(sentTexts.filter((t) => t.includes("𝐏𝐨𝐧𝐠")).length, 2);
});
