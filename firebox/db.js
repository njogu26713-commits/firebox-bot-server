const mongoose = require("mongoose");
mongoose.set("bufferCommands", false); // Fail fast when MongoDB is not connected

let isDatabaseOnline = false;

const initDb = async () => {
    const uri = process.env.MONGO_URL || process.env.MONGODB_URI || process.env.MONGO_PUBLIC_URL;
    if (!uri) {
        console.log("ℹ️  No MongoDB URI set. Using JSON file fallback store.");
        return;
    }
    if (mongoose.connection.readyState === 1) {
        isDatabaseOnline = true;
        return;
    }
    try {
        const connectOptions = { serverSelectionTimeoutMS: 5000 };
        // Do not silently move an existing installation to a new database.
        // When MONGODB_DATABASE is unset, MongoDB must use the database named
        // in the URI, which is how older deployments stored their records.
        if (process.env.MONGODB_DATABASE) connectOptions.dbName = process.env.MONGODB_DATABASE;
        await mongoose.connect(uri, connectOptions);
        isDatabaseOnline = true;
        console.log("🗄️ MongoDB connected successfully.");

        mongoose.connection.on("disconnected", () => {
            isDatabaseOnline = false;
            console.warn("⚠️ MongoDB disconnected. Falling back to JSON store.");
        });
        mongoose.connection.on("reconnected", () => {
            isDatabaseOnline = true;
            console.log("✅ MongoDB reconnected.");
        });
    } catch (e) {
        console.error("❌ MongoDB connection failed:", e.message);
        isDatabaseOnline = false;
    }
};

/**
 * Wraps a Mongoose document with Sequelize-compatible helpers
 * (.dataValues, .update(), .save()) so existing commands work unchanged.
 */
function toCompat(doc) {
    if (!doc) return null;
    if (!Object.getOwnPropertyDescriptor(doc, "dataValues")) {
        Object.defineProperty(doc, "dataValues", {
            get() { return doc.toObject ? doc.toObject() : { ...doc }; },
            configurable: true
        });
    }
    if (!doc.update) {
        doc.update = async (changes) => {
            Object.assign(doc, changes);
            await doc.save();
            return doc;
        };
    }
    return doc;
}

module.exports = { mongoose, initDb, isOnline: () => isDatabaseOnline, toCompat };
