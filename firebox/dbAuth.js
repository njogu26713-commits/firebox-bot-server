const { BufferJSON, initAuthCreds, proto } = require("@whiskeysockets/baileys");
const { useMultiFileAuthState } = require("@whiskeysockets/baileys");
const mongoose = require("mongoose");
const { isOnline } = require("./db");

function withDbTimeout(promise, ms = 8000) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Auth DB operation timed out after ${ms}ms`)), ms);
            if (timer.unref) timer.unref();
        }),
    ]).finally(() => clearTimeout(timer));
}

const authSchema = new mongoose.Schema({
    keyId: { type: String, required: true, unique: true },
    value: { type: String },
}, { timestamps: true });

let BaileysAuth = null;
try {
    BaileysAuth = mongoose.model("BaileysAuth");
} catch {
    BaileysAuth = mongoose.model("BaileysAuth", authSchema);
}

async function useDatabaseAuthState(sessionName = "session") {
    if (!isOnline()) {
        console.log("💾 MongoDB offline. Falling back to useMultiFileAuthState.");
        return useMultiFileAuthState(sessionName);
    }

    // Baileys can emit several creds.update/key.set events in a short burst.
    // Serializing writes prevents concurrent Mongo operations from exhausting
    // the pool and makes a slow database visible as one bounded queue instead
    // of many independent 8.5s timeouts.
    let writeQueue = Promise.resolve();
    const enqueueWrite = (operation) => {
        const next = writeQueue.then(operation, operation);
        writeQueue = next.catch(() => {});
        return next;
    };

    const writeData = async (data, keyId) => {
        if (!isOnline() || mongoose.connection.readyState !== 1) return;
        return enqueueWrite(async () => {
            try {
                const value = JSON.stringify(data, BufferJSON.replacer);
                await withDbTimeout(
                    BaileysAuth.findOneAndUpdate({ keyId }, { keyId, value }, { upsert: true, returnDocument: "after" }).maxTimeMS(8000),
                    8500
                );
            } catch (e) {
                console.error("❌ Auth write error:", e.message);
            }
        });
    };

    const readData = async (keyId) => {
        if (!isOnline() || mongoose.connection.readyState !== 1) return null;
        try {
            const record = await withDbTimeout(
                BaileysAuth.findOne({ keyId }).maxTimeMS(8000).lean(),
                8500
            );
            return record ? JSON.parse(record.value, BufferJSON.reviver) : null;
        } catch (e) {
            console.error("❌ Auth read error:", e.message);
            // A database error is not the same as a missing credential. Let
            // the caller stop rather than silently creating a new session that
            // would overwrite or replace the only durable WhatsApp identity.
            throw e;
        }
    };

    const removeData = async (keyId) => {
        if (!isOnline() || mongoose.connection.readyState !== 1) return;
        return enqueueWrite(async () => {
            try {
                await withDbTimeout(
                    BaileysAuth.deleteOne({ keyId }).maxTimeMS(8000),
                    8500
                );
            } catch (e) {
                console.error("❌ Auth remove error:", e.message);
            }
        });
    };

    const credsKey = `${sessionName}_creds`;
    let creds = await readData(credsKey);
    if (!creds) {
        creds = initAuthCreds();
        await writeData(creds, credsKey);
    }

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(ids.map(async (id) => {
                        const keyId = `${sessionName}_${type}_${id}`;
                        let value = await readData(keyId);
                        if (type === "app-state-sync-key" && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[id] = value;
                    }));
                    return data;
                },
                set: async (data) => {
                    if (!isOnline() || mongoose.connection.readyState !== 1) return;
                    const operations = [];
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const keyId = `${sessionName}_${category}_${id}`;
                            if (value) {
                                operations.push({
                                    updateOne: {
                                        filter: { keyId },
                                        update: { $set: { keyId, value: JSON.stringify(value, BufferJSON.replacer) } },
                                        upsert: true,
                                    },
                                });
                            } else {
                                operations.push({ deleteOne: { filter: { keyId } } });
                            }
                        }
                    }
                    if (!operations.length) return;
                    return enqueueWrite(async () => {
                        try {
                            await withDbTimeout(
                                BaileysAuth.bulkWrite(operations, { ordered: false }).then(() => undefined),
                                8500
                            );
                        } catch (e) {
                            console.error("❌ Auth batch write error:", e.message);
                        }
                    });
                }
            }
        },
        saveCreds: async () => writeData(creds, credsKey)
    };
}

/** Delete every persisted Baileys credential and signal key for a session. */
async function clearDatabaseAuthState(sessionName = "session") {
    if (!isOnline()) return false;
    const escapedPrefix = `${sessionName}_`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await BaileysAuth.deleteMany({ keyId: { $regex: `^${escapedPrefix}` } }).maxTimeMS(15000);
    return true;
}

/** Return bot IDs whose Baileys credential records are persisted in MongoDB. */
async function listDatabaseAuthBotIds() {
    if (!isOnline()) return [];
    const rows = await BaileysAuth.find({ keyId: { $regex: /^saas_.+_creds$/ } })
        .select({ keyId: 1, value: 1 })
        .lean()
        .maxTimeMS(15000);
    return rows
        .filter(row => {
            try { return JSON.parse(row.value || "{}").registered === true; } catch (_) { return false; }
        })
        .map(row => String(row.keyId).match(/^saas_(.+)_creds$/)?.[1])
        .filter(Boolean);
}

module.exports = { useDatabaseAuthState, clearDatabaseAuthState, listDatabaseAuthBotIds };
