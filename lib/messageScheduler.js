const jobs = new Map();
let nextId = 1;

function schedule(sock, jid, delayMs, text) {
    const id = String(nextId++);
    const timer = setTimeout(async () => {
        jobs.delete(id);
        try { await sock.sendMessage(jid, { text }); }
        catch (error) { console.error(`[scheduler] Job ${id} failed:`, error.message); }
    }, delayMs);
    if (timer.unref) timer.unref();
    jobs.set(id, { timer, jid, text, runAt: Date.now() + delayMs });
    return { id, runAt: Date.now() + delayMs };
}

function cancel(id) {
    const job = jobs.get(String(id));
    if (!job) return false;
    clearTimeout(job.timer);
    jobs.delete(String(id));
    return true;
}

module.exports = { schedule, cancel };
