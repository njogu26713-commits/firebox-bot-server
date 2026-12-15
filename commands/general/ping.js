module.exports = {
    name: "ping",
    aliases: ["p"],
    description: "Check bot speed",
    category: "general",
    execute: async (ctx) => {
        const start = Date.now();
        console.log(`[.ping] Sending initial probe to ${ctx.jid}.`);
        const sent = await ctx.sock.sendMessage(ctx.jid, { text: "Testing speed..." });
        console.log(`[.ping] Initial probe send completed; messageId=${sent?.key?.id || "unknown"}.`);
        const end = Date.now();
        console.log(`[.ping] Editing probe message with result.`);
        await ctx.sock.sendMessage(ctx.jid, { 
            text: `Firebox 𝐏𝐨𝐧𝐠! Speed: \`${end - start}ms\``,
            edit: sent.key 
        });
        console.log(`[.ping] Result edit completed.`);
    }
};
