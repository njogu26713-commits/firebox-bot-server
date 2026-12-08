const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const axios = require("axios");
const FormData = require("form-data");
const { downloadMediaMessage } = require("@whiskeysockets/baileys");

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function unwrapMessage(message) {
    let current = message;
    for (let i = 0; i < 4 && current; i += 1) {
        if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
        else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
        else if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
        else break;
    }
    return current || {};
}

function quotedMessage(msg) {
    return msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage
        || msg?.message?.imageMessage?.contextInfo?.quotedMessage
        || msg?.message?.videoMessage?.contextInfo?.quotedMessage
        || msg?.message?.documentMessage?.contextInfo?.quotedMessage;
}

function mediaFromContext(msg, kinds = ["image", "video", "audio", "document"]) {
    const quoted = unwrapMessage(quotedMessage(msg));
    const current = unwrapMessage(msg?.message);
    const candidates = [quoted, current];
    for (const candidate of candidates) {
        for (const kind of kinds) {
            const value = candidate?.[`${kind}Message`];
            if (value) return { kind, message: candidate, media: value };
        }
    }
    return null;
}

async function downloadContextMedia(msg, kinds) {
    const found = mediaFromContext(msg, kinds);
    if (!found) throw new Error(`Reply to or send a ${kinds.join("/")} file.`);
    const buffer = await downloadMediaMessage(
        { key: msg.key || {}, message: found.message },
        "buffer",
        {},
        { logger: silentLogger, reuploadRequest: msg.reuploadRequest }
    );
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("The media could not be downloaded.");
    if (buffer.length > MAX_INPUT_BYTES) throw new Error("That file is too large. Maximum size is 64 MB.");
    return { ...found, buffer, mimetype: found.media.mimetype || "" };
}

async function withTempDir(prefix, fn) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
    try { return await fn(dir); }
    finally { await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function runFfmpeg(args, options = {}) {
    try {
        await execFileAsync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args], {
            timeout: options.timeout || 180000,
            maxBuffer: 2 * 1024 * 1024
        });
    } catch (error) {
        const detail = String(error.stderr || error.message || "FFmpeg failed").trim().split("\n").pop();
        throw new Error(detail || "FFmpeg failed to process the media.");
    }
}

async function probe(file) {
    const { stdout } = await execFileAsync(FFPROBE, [
        "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file
    ], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
}

function isVideo(found) {
    return found.kind === "video" || found.mimetype.startsWith("video/");
}

function isAudio(found) {
    return found.kind === "audio" || found.mimetype.startsWith("audio/");
}

async function sendFile(sock, jid, msg, file, kind, caption) {
    const payload = kind === "video"
        ? { video: { url: file }, mimetype: "video/mp4", caption }
        : kind === "audio"
            ? { audio: { url: file }, mimetype: "audio/mpeg", ptt: false }
            : { image: { url: file }, mimetype: "image/jpeg", caption };
    return sock.sendMessage(jid, payload, { quoted: msg });
}

async function sendBuffer(sock, jid, msg, buffer, kind, caption, mimetype) {
    const payload = kind === "video"
        ? { video: buffer, mimetype: mimetype || "video/mp4", caption }
        : kind === "audio"
            ? { audio: buffer, mimetype: mimetype || "audio/mpeg", ptt: false }
            : { image: buffer, mimetype: mimetype || "image/jpeg", caption };
    return sock.sendMessage(jid, payload, { quoted: msg });
}

function parseDimensions(args, defaults = {}) {
    const numbers = args.map(Number).filter(Number.isFinite).map(n => Math.max(1, Math.round(n)));
    return { width: numbers[0] || defaults.width, height: numbers[1] || defaults.height };
}

async function transcribeAudio(file, withSegments = false) {
    const key = String(process.env.OPENAI_API_KEY || "").trim();
    if (!key) throw new Error("Transcription requires OPENAI_API_KEY to be configured.");
    const form = new FormData();
    form.append("file", fs.createReadStream(file), { filename: path.basename(file) });
    form.append("model", process.env.OPENAI_TRANSCRIPTION_MODEL || "whisper-1");
    if (withSegments) {
        form.append("response_format", "verbose_json");
        form.append("timestamp_granularities[]", "segment");
    }
    const response = await axios.post("https://api.openai.com/v1/audio/transcriptions", form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${key}` },
        timeout: 180000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity
    });
    return response.data;
}

async function transcribeVideo(buffer, extension = "mp4", withSegments = false) {
    return withTempDir("firebox-transcribe-", async dir => {
        const input = path.join(dir, `input.${extension}`);
        const audio = path.join(dir, "audio.mp3");
        await fs.promises.writeFile(input, buffer);
        await runFfmpeg(["-i", input, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "64k", audio]);
        return transcribeAudio(audio, withSegments);
    });
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "unknown";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes; let index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
    return `${value.toFixed(index ? 2 : 0)} ${units[index]}`;
}

module.exports = {
    unwrapMessage, quotedMessage, mediaFromContext, downloadContextMedia,
    withTempDir, runFfmpeg, probe, isVideo, isAudio, sendFile, sendBuffer,
    parseDimensions, transcribeAudio, transcribeVideo, formatBytes
};
