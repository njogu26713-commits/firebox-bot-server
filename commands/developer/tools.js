const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");

const MAX_INPUT = 12000;
const MAX_PORTS = 20;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function reply(ctx, text) {
    return ctx.sock.sendMessage(ctx.jid, { text }, { quoted: ctx.msg });
}

function input(ctx) {
    return ctx.args.join(" ").trim();
}

function usage(ctx, text) {
    return reply(ctx, `❓ *Usage:* ${text}`);
}

function formatJson(value) {
    return JSON.stringify(value, null, 2);
}

function base32Encode(buffer) {
    let bits = 0;
    let value = 0;
    let output = "";
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    return output;
}

function base32Decode(text) {
    const normalized = text.toUpperCase().replace(/[=\s-]/g, "");
    if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) throw new Error("Invalid Base32 text.");
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const char of normalized) {
        value = (value << 5) | BASE32_ALPHABET.indexOf(char);
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(bytes);
}

function parseUrl(raw) {
    const value = String(raw || "").trim();
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only HTTP and HTTPS URLs are supported.");
    return url;
}

function requestUrl(url, options = {}) {
    const transport = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const request = transport.request(url, {
            method: options.method || "GET",
            headers: { "User-Agent": "Firebox-Bot-Utility/1.0", ...(options.headers || {}) },
            rejectUnauthorized: true,
            timeout: 10000,
        }, response => {
            const chunks = [];
            let size = 0;
            response.on("data", chunk => {
                size += chunk.length;
                if (size <= 50000) chunks.push(chunk);
            });
            response.on("end", () => resolve({
                status: response.statusCode,
                statusMessage: response.statusMessage,
                headers: response.headers,
                body: Buffer.concat(chunks).toString("utf8").slice(0, 50000),
                duration: Date.now() - started,
            }));
        });
        request.on("timeout", () => request.destroy(new Error("Request timed out after 10 seconds.")));
        request.on("error", reject);
        request.end();
    });
}

function parsePorts(value) {
    const ports = new Set();
    for (const part of String(value || "").split(",")) {
        const token = part.trim();
        if (!token) continue;
        const range = token.match(/^(\d+)-(\d+)$/);
        if (range) {
            const start = Number(range[1]);
            const end = Number(range[2]);
            if (end < start || end - start + 1 > MAX_PORTS) throw new Error(`Port ranges are limited to ${MAX_PORTS} ports.`);
            for (let port = start; port <= end; port++) ports.add(port);
        } else if (/^\d+$/.test(token)) ports.add(Number(token));
        else throw new Error(`Invalid port: ${token}`);
    }
    if (!ports.size || ports.size > MAX_PORTS || [...ports].some(port => port < 1 || port > 65535)) throw new Error(`Provide 1-${MAX_PORTS} valid ports from 1 to 65535.`);
    return [...ports];
}

function checkPort(host, port) {
    return new Promise(resolve => {
        const socket = net.createConnection({ host, port });
        const finish = (open, error = "") => { socket.destroy(); resolve({ port, open, error }); };
        socket.setTimeout(1500, () => finish(false, "timeout"));
        socket.once("connect", () => finish(true));
        socket.once("error", error => finish(false, error.code || "unreachable"));
    });
}

const json = {
    name: "json", aliases: ["jsonformat"], description: "Format JSON.", category: "developer",
    async execute(ctx) {
        const value = input(ctx);
        if (!value) return usage(ctx, "`.json <JSON>`");
        if (value.length > MAX_INPUT) return reply(ctx, "⚠️ JSON input is too large.");
        try { return reply(ctx, `🧾 *FORMATTED JSON*\n\n\`\`\`json\n${formatJson(JSON.parse(value))}\n\`\`\``); }
        catch (error) { return reply(ctx, `❌ Invalid JSON: ${error.message}`); }
    },
};

const jsonvalidate = {
    name: "jsonvalidate", aliases: ["validatejson"], description: "Validate JSON.", category: "developer",
    async execute(ctx) {
        const value = input(ctx);
        if (!value) return usage(ctx, "`.jsonvalidate <JSON>`");
        try { JSON.parse(value); return reply(ctx, "✅ *VALID JSON*\n\nThe supplied text is syntactically valid JSON."); }
        catch (error) { return reply(ctx, `❌ *INVALID JSON*\n\n${error.message}`); }
    },
};

const base32 = {
    name: "base32", aliases: ["b32"], description: "Encode or decode Base32.", category: "developer",
    async execute(ctx) {
        const action = (ctx.args.shift() || "").toLowerCase();
        const value = ctx.args.join(" ").trim();
        if (!value || !["encode", "decode"].includes(action)) return usage(ctx, "`.base32 encode <text>` or `.base32 decode <Base32>`");
        try { const result = action === "encode" ? base32Encode(Buffer.from(value)) : base32Decode(value).toString("utf8"); return reply(ctx, `🔤 *BASE32 ${action.toUpperCase()}*\n\n\`${result}\``); }
        catch (error) { return reply(ctx, `❌ ${error.message}`); }
    },
};

const urlencode = {
    name: "urlencode", aliases: ["urlencode", "urldecode"], description: "Encode or decode URL text.", category: "developer",
    async execute(ctx) {
        const action = (ctx.args.shift() || "").toLowerCase();
        const value = ctx.args.join(" ");
        if (!value || !["encode", "decode"].includes(action)) return usage(ctx, "`.urlencode encode <text>` or `.urlencode decode <text>`");
        try { const result = action === "encode" ? encodeURIComponent(value) : decodeURIComponent(value); return reply(ctx, `🔗 *URL ${action.toUpperCase()}*\n\n${result}`); }
        catch (error) { return reply(ctx, `❌ Invalid URL-encoded text: ${error.message}`); }
    },
};

const jwt = {
    name: "jwt", aliases: ["jwtdecode"], description: "Decode JWT tokens without verifying them.", category: "developer",
    async execute(ctx) {
        const token = input(ctx);
        if (!token) return usage(ctx, "`.jwt <token>`");
        const parts = token.split(".");
        if (parts.length !== 3) return reply(ctx, "❌ A JWT must contain three dot-separated parts.");
        try {
            const decode = part => JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64url").toString("utf8"));
            return reply(ctx, `🔐 *JWT DECODED*\n\n*Header*\n\`\`\`json\n${formatJson(decode(parts[0]))}\n\`\`\`\n\n*Payload*\n\`\`\`json\n${formatJson(decode(parts[1]))}\n\`\`\`\n\n⚠️ _Decoded only. Signature and claims were not verified._`);
        } catch (error) { return reply(ctx, `❌ Invalid JWT JSON: ${error.message}`); }
    },
};

const uuid = {
    name: "uuid", aliases: ["uuidv4"], description: "Generate a UUID.", category: "developer",
    async execute(ctx) { return reply(ctx, `🆔 *UUID v4*\n\n\`${crypto.randomUUID()}\``); },
};

const password = {
    name: "password", aliases: ["genpassword", "strongpassword"], description: "Generate a strong random password.", category: "developer",
    async execute(ctx) {
        const requested = Number(ctx.args[0] || 20);
        if (!Number.isInteger(requested) || requested < 12 || requested > 128) return usage(ctx, "`.password [length 12-128]`");
        const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*_-+=?";
        let result = "";
        while (result.length < requested) result += alphabet[crypto.randomInt(alphabet.length)];
        return reply(ctx, `🔑 *STRONG PASSWORD*\n\n\`${result.slice(0, requested)}\`\n\n⚠️ _Save it in a password manager and do not share it in chat._`);
    },
};

const hashcheck = {
    name: "hashcheck", aliases: ["hashidentify"], description: "Identify likely hash formats.", category: "developer",
    async execute(ctx) {
        const value = input(ctx);
        if (!value) return usage(ctx, "`.hashcheck <hash>`");
        const clean = value.replace(/^\$2[aby]?\$\d{2}\$/, "");
        const matches = [];
        if (/^[a-f0-9]{32}$/i.test(clean)) matches.push("MD5 or NTLM (ambiguous)");
        if (/^[a-f0-9]{40}$/i.test(clean)) matches.push("SHA-1");
        if (/^[a-f0-9]{64}$/i.test(clean)) matches.push("SHA-256");
        if (/^[a-f0-9]{128}$/i.test(clean)) matches.push("SHA-512");
        if (/^\$2[aby]?\$\d{2}\$/.test(value)) matches.push("bcrypt");
        if (/^\$argon2(id|i|d)\$/.test(value)) matches.push("Argon2");
        return reply(ctx, `🧪 *HASH FORMAT CHECK*\n\n*Likely format:* ${matches.length ? matches.join(", ") : "Unknown"}\n\n⚠️ _Length and syntax cannot prove the exact algorithm. No cracking or lookup was performed._`);
    },
};

const portscan = {
    name: "portscan", aliases: ["portcheck"], description: "Check selected TCP ports on an authorized host.", category: "developer",
    async execute(ctx) {
        const args = [...ctx.args];
        if ((args.shift() || "").toLowerCase() !== "authorized") return usage(ctx, "`.portscan authorized <host> <port[,port] or range>`");
        const host = args.shift();
        if (!host || !args[0]) return usage(ctx, "`.portscan authorized example.com 80,443,8080`\n\n_Only scan systems you own or have permission to test._");
        let ports;
        try { ports = parsePorts(args[0]); } catch (error) { return reply(ctx, `❌ ${error.message}`); }
        try { const results = await Promise.all(ports.map(port => checkPort(host, port))); const lines = results.map(result => `• ${result.port}: ${result.open ? "OPEN" : `closed/unreachable (${result.error})`}`); return reply(ctx, `🛡️ *AUTHORIZED TCP PORT CHECK*\n\n*Host:* ${host}\n${lines.join("\n")}\n\n⚠️ _TCP connect check only; maximum ${MAX_PORTS} ports._`); }
        catch (error) { return reply(ctx, `❌ Port check failed: ${error.message}`); }
    },
};

const httpstatus = {
    name: "httpstatus", aliases: ["statuscode"], description: "Explain an HTTP status code.", category: "developer",
    async execute(ctx) {
        const code = Number(ctx.args[0]);
        if (!Number.isInteger(code) || code < 100 || code > 599) return usage(ctx, "`.httpstatus <100-599>`");
        const descriptions = { 200: "OK — request succeeded", 201: "Created — resource created", 204: "No Content — succeeded without a body", 301: "Moved Permanently", 302: "Found — temporary redirect", 304: "Not Modified", 400: "Bad Request", 401: "Unauthorized — authentication required", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 408: "Request Timeout", 409: "Conflict", 422: "Unprocessable Content", 429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };
        const family = code < 200 ? "informational" : code < 300 ? "successful" : code < 400 ? "redirection" : code < 500 ? "client error" : "server error";
        return reply(ctx, `🌐 *HTTP ${code}*\n\n*Category:* ${family}\n*Meaning:* ${descriptions[code] || "Standard HTTP status; consult the service documentation for exact meaning."}`);
    },
};

const sslcheck = {
    name: "sslcheck", aliases: ["tlscert"], description: "Inspect an HTTPS certificate.", category: "developer",
    async execute(ctx) {
        const raw = input(ctx);
        if (!raw) return usage(ctx, "`.sslcheck <hostname[:port]>`");
        const [hostPart, portPart] = raw.replace(/^https?:\/\//i, "").split("/")[0].split(":");
        const host = hostPart;
        const port = Number(portPart || 443);
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return reply(ctx, "❌ Provide a valid hostname and port.");
        return new Promise(resolve => {
            const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: 10000 }, () => {
                const cert = socket.getPeerCertificate();
                const validFrom = cert.valid_from || "unknown";
                const validTo = cert.valid_to || "unknown";
                const authorized = socket.authorized ? "yes" : `no (${socket.authorizationError || "certificate warning"})`;
                socket.end();
                resolve(reply(ctx, `🔒 *TLS CERTIFICATE*\n\n*Host:* ${host}:${port}\n*Subject:* ${cert.subject?.CN || "unknown"}\n*Issuer:* ${cert.issuer?.CN || cert.issuer?.O || "unknown"}\n*Valid from:* ${validFrom}\n*Valid to:* ${validTo}\n*Authorized by Node:* ${authorized}\n*Protocol:* ${socket.getProtocol() || "unknown"}`));
            });
            socket.setTimeout(10000, () => socket.destroy(new Error("TLS connection timed out.")));
            socket.on("error", error => resolve(reply(ctx, `❌ TLS check failed: ${error.message}`)));
        });
    },
};

const headers = {
    name: "headers", aliases: ["httpheaders"], description: "Inspect HTTP response headers.", category: "developer",
    async execute(ctx) {
        const raw = input(ctx);
        if (!raw) return usage(ctx, "`.headers <https://example.com>`");
        try { const url = parseUrl(raw); const result = await requestUrl(url, { method: "HEAD" }); const lines = Object.entries(result.headers).map(([key, value]) => `• *${key}:* ${Array.isArray(value) ? value.join(", ") : value}`); return reply(ctx, `📨 *HTTP HEADERS*\n\n*URL:* ${url.href}\n*Status:* ${result.status}\n\n${lines.join("\n")}`); }
        catch (error) { return reply(ctx, `❌ Header request failed: ${error.message}`); }
    },
};

const api = {
    name: "api", aliases: ["apitest"], description: "Test a read-only HTTP API endpoint.", category: "developer",
    async execute(ctx) {
        const raw = input(ctx);
        if (!raw) return usage(ctx, "`.api <https://api.example.com/endpoint>`");
        try { const url = parseUrl(raw); const result = await requestUrl(url, { method: "GET", headers: { Accept: "application/json, text/plain;q=0.9" } }); let body = result.body || "(empty response)"; try { body = formatJson(JSON.parse(body)); } catch (_) {} return reply(ctx, `🧪 *API TEST*\n\n*URL:* ${url.href}\n*Status:* ${result.status} ${result.statusMessage || ""}\n*Time:* ${result.duration} ms\n\n\`\`\`${body.length < 4500 && /^\\s*[[{]/.test(body) ? "json" : ""}\n${body.slice(0, 4500)}\n\`\`\``); }
        catch (error) { return reply(ctx, `❌ API request failed: ${error.message}`); }
    },
};

const regexcheck = {
    name: "regexcheck", aliases: ["regex-test"], description: "Test a regular expression against text.", category: "developer",
    async execute(ctx) {
        const raw = input(ctx);
        const separator = raw.indexOf(" | ");
        if (separator < 1) return usage(ctx, "`.regexcheck <pattern> | <text>`");
        const pattern = raw.slice(0, separator).trim();
        const text = raw.slice(separator + 3);
        try { const match = new RegExp(pattern, "u").exec(text); return reply(ctx, `🧩 *REGEX CHECK*\n\n*Pattern:* \`${pattern}\`\n*Result:* ${match ? "✅ Match found" : "❌ No match"}${match ? `\n*Matched text:* ${match[0]}` : ""}`); }
        catch (error) { return reply(ctx, `❌ Invalid regular expression: ${error.message}`); }
    },
};

const githelp = {
    name: "githelp", aliases: ["git", "gitcommands"], description: "Show common Git commands.", category: "developer",
    async execute(ctx) {
        const topic = input(ctx).toLowerCase();
        const sections = {
            basics: "• `git status` — view changes\n• `git add .` — stage changes\n• `git commit -m \"message\"` — create a commit\n• `git log --oneline` — view history",
            branch: "• `git branch` — list branches\n• `git switch -c feature/name` — create and switch\n• `git merge branch` — merge a branch\n• `git branch -d name` — delete a merged branch",
            remote: "• `git remote -v` — view remotes\n• `git pull --rebase` — update safely\n• `git push origin main` — push main\n• `git clone <url>` — clone a repository",
            undo: "• `git restore file` — discard unstaged edits\n• `git restore --staged file` — unstage a file\n• `git revert <commit>` — create a safe undo commit\n• `git reset` — use carefully; it rewrites local state",
        };
        const selected = sections[topic] ? `*${topic.toUpperCase()}*\n\n${sections[topic]}` : Object.entries(sections).map(([key, value]) => `*${key.toUpperCase()}*\n${value}`).join("\n\n");
        return reply(ctx, `🧰 *GIT HELP*\n\n${selected}\n\n_Use githelp basics, githelp branch, githelp remote, or githelp undo for one topic._`);
    },
};

module.exports = { json, jsonvalidate, base32, urlencode, jwt, uuid, password, hashcheck, portscan, httpstatus, sslcheck, headers, api, regexcheck, githelp };
