const fs = require("node:fs");
const path = require("node:path");
const axios = require("axios");
const FormData = require("form-data");
const { Jimp } = require("jimp");
const {
    downloadContextMedia, withTempDir, runFfmpeg, probe, isVideo, isAudio,
    sendBuffer, parseDimensions, transcribeVideo, formatBytes
} = require("../../lib/mediaTools");

async function requireMedia(ctx, kinds, label) {
    try { return await downloadContextMedia(ctx.msg, kinds); }
    catch (error) {
        await ctx.sock.sendMessage(ctx.jid, { text: `⚠️ ${error.message}\n\nReply to ${label} and try again.` }, { quoted: ctx.msg });
        return null;
    }
}

async function processFfmpeg(ctx, kinds, outputKind, caption, buildArgs, extension = "jpg") {
    const found = await requireMedia(ctx, kinds, outputKind === "video" ? "a video" : "an image");
    if (!found) return;
    try {
        await ctx.sock.sendMessage(ctx.jid, { text: "⏳ Processing media…" }, { quoted: ctx.msg });
        await withTempDir("firebox-media-", async dir => {
            const input = path.join(dir, `input.${extension}`);
            const output = path.join(dir, `output.${outputKind === "video" ? "mp4" : "jpg"}`);
            await fs.promises.writeFile(input, found.buffer);
            await runFfmpeg(buildArgs(input, output, found));
            const result = await fs.promises.readFile(output);
            await sendBuffer(ctx.sock, ctx.jid, ctx.msg, result, outputKind, caption);
        });
    } catch (error) {
        console.error(`${caption} command error:`, error);
        await ctx.sock.sendMessage(ctx.jid, { text: `❌ ${caption} failed: ${error.message}` }, { quoted: ctx.msg });
    }
}

const removebg = {
    name: "removebg", aliases: ["rmbg", "bgremove"], category: "media",
    description: "Remove an image background.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["image"], "an image");
        if (!found) return;
        try {
            await ctx.sock.sendMessage(ctx.jid, { text: "⏳ Removing the image background…" }, { quoted: ctx.msg });
            let result;
            if (process.env.REMOVEBG_API_KEY) {
                const form = new FormData();
                form.append("image_file", found.buffer, { filename: "input.jpg" });
                form.append("size", "auto");
                const response = await axios.post("https://api.remove.bg/v1.0/removebg", form, {
                    headers: { ...form.getHeaders(), "X-Api-Key": process.env.REMOVEBG_API_KEY },
                    responseType: "arraybuffer", timeout: 120000
                });
                result = Buffer.from(response.data);
            } else {
                // Local fallback removes a mostly uniform border background.
                const image = await Jimp.read(found.buffer);
                const samples = [image.getPixelColor(0, 0), image.getPixelColor(image.bitmap.width - 1, 0), image.getPixelColor(0, image.bitmap.height - 1), image.getPixelColor(image.bitmap.width - 1, image.bitmap.height - 1)];
                const avg = samples.reduce((a, c) => ({ r: a.r + ((c >> 24) & 255), g: a.g + ((c >> 16) & 255), b: a.b + ((c >> 8) & 255) }), { r: 0, g: 0, b: 0 });
                const bg = { r: avg.r / 4, g: avg.g / 4, b: avg.b / 4 };
                image.scan((x, y, idx) => {
                    const r = image.bitmap.data[idx]; const g = image.bitmap.data[idx + 1]; const b = image.bitmap.data[idx + 2];
                    const distance = Math.sqrt((r - bg.r) ** 2 + (g - bg.g) ** 2 + (b - bg.b) ** 2);
                    if (distance < 42) image.bitmap.data[idx + 3] = 0;
                });
                result = await image.getBuffer("image/png");
            }
            await sendBuffer(ctx.sock, ctx.jid, ctx.msg, result, "image", "✅ Background removed.", "image/png");
        } catch (error) {
            console.error("removebg command error:", error);
            await ctx.sock.sendMessage(ctx.jid, { text: `❌ Background removal failed: ${error.message}` }, { quoted: ctx.msg });
        }
    }
};

const enhance = {
    name: "enhance", aliases: ["improve", "fiximage"], category: "media",
    description: "Enhance image quality and clarity.",
    execute: ctx => processFfmpeg(ctx, ["image"], "image", "✅ Image enhanced.", (input, output) => ["-i", input, "-vf", "eq=contrast=1.08:brightness=0.025:saturation=1.12,unsharp=5:5:0.55", "-q:v", "2", output])
};

const upscale = {
    name: "upscale", aliases: ["hd", "double"], category: "media",
    description: "Increase image resolution by 2x.",
    execute: ctx => processFfmpeg(ctx, ["image"], "image", "✅ Image upscaled 2x.", (input, output) => ["-i", input, "-vf", "scale=iw*2:ih*2:flags=lanczos", "-q:v", "2", output])
};

const compress = {
    name: "compress", aliases: ["shrink", "reduce"], category: "media",
    description: "Compress an image or video.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["image", "video"], "an image or video");
        if (!found) return;
        const video = isVideo(found);
        try {
            await ctx.sock.sendMessage(ctx.jid, { text: "⏳ Processing media…" }, { quoted: ctx.msg });
            await withTempDir("firebox-compress-", async dir => {
                const input = path.join(dir, video ? "input.mp4" : "input.jpg");
                const output = path.join(dir, video ? "output.mp4" : "output.jpg");
                await fs.promises.writeFile(input, found.buffer);
                await runFfmpeg(video
                    ? ["-i", input, "-c:v", "libx264", "-crf", "30", "-preset", "veryfast", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", output]
                    : ["-i", input, "-q:v", "8", output]);
                await sendBuffer(ctx.sock, ctx.jid, ctx.msg, await fs.promises.readFile(output), video ? "video" : "image", "✅ Media compressed.");
            });
        } catch (error) {
            await ctx.sock.sendMessage(ctx.jid, { text: `❌ Compression failed: ${error.message}` }, { quoted: ctx.msg });
        }
    }
};

const blur = {
    name: "blur", aliases: ["blurimage"], category: "media",
    description: "Blur an image.",
    execute: ctx => processFfmpeg(ctx, ["image"], "image", "✅ Image blurred.", (input, output) => ["-i", input, "-vf", "boxblur=10:1", "-q:v", "3", output])
};

const crop = {
    name: "crop", aliases: ["cropimage"], category: "media",
    description: "Crop an image. Optional arguments: width height x y.",
    execute: ctx => {
        const nums = ctx.args.map(Number).filter(Number.isFinite).map(n => Math.max(1, Math.round(n)));
        const [w, h, x, y] = nums;
        const filter = w && h ? `crop=${w}:${h}:${x || 0}:${y || 0}` : "crop=min(iw\,ih):min(iw\,ih):(iw-min(iw\,ih))/2:(ih-min(iw\,ih))/2";
        return processFfmpeg(ctx, ["image"], "image", "✅ Image cropped.", (input, output) => ["-i", input, "-vf", filter, "-q:v", "2", output]);
    }
};

const resize = {
    name: "resize", aliases: ["resizeimage"], category: "media",
    description: "Resize an image while preserving its aspect ratio. Usage: .resize width [height].",
    execute: ctx => {
        const { width, height } = parseDimensions(ctx.args, {});
        if (!width) return ctx.sock.sendMessage(ctx.jid, { text: "⚠️ Usage: `.resize <width> [height]`" }, { quoted: ctx.msg });
        const scale = height ? `scale=${width}:${height}:force_original_aspect_ratio=decrease` : `scale=${width}:-2`;
        return processFfmpeg(ctx, ["image"], "image", "✅ Image resized.", (input, output) => ["-i", input, "-vf", scale, "-q:v", "2", output]);
    }
};

const transcribevideo = {
    name: "transcribevideo", aliases: ["transcribe", "videototext"], category: "media",
    description: "Extract spoken words from a video.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["video"], "a video");
        if (!found) return;
        try {
            await ctx.sock.sendMessage(ctx.jid, { text: "⏳ Transcribing the video…" }, { quoted: ctx.msg });
            const data = await transcribeVideo(found.buffer, "mp4");
            const text = String(data.text || "").trim();
            if (!text) throw new Error("No spoken words were detected.");
            await ctx.sock.sendMessage(ctx.jid, { text: `📝 *VIDEO TRANSCRIPT*\n\n${text}` }, { quoted: ctx.msg });
        } catch (error) {
            await ctx.sock.sendMessage(ctx.jid, { text: `❌ Video transcription failed: ${error.message}` }, { quoted: ctx.msg });
        }
    }
};

const videogif = {
    name: "videogif", aliases: ["togif", "gifvideo"], category: "media",
    description: "Convert a video to GIF.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["video"], "a video");
        if (!found) return;
        try {
            await ctx.sock.sendMessage(ctx.jid, { text: "⏳ Converting video to GIF…" }, { quoted: ctx.msg });
            await withTempDir("firebox-gif-", async dir => {
                const input = path.join(dir, "input.mp4"); const output = path.join(dir, "output.gif");
                await fs.promises.writeFile(input, found.buffer);
                await runFfmpeg(["-i", input, "-vf", "fps=12,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=96[p];[s1][p]paletteuse", "-loop", "0", output]);
                await ctx.sock.sendMessage(ctx.jid, { video: await fs.promises.readFile(output), gifPlayback: true, caption: "✅ GIF created." }, { quoted: ctx.msg });
            });
        } catch (error) { await ctx.sock.sendMessage(ctx.jid, { text: `❌ GIF conversion failed: ${error.message}` }, { quoted: ctx.msg }); }
    }
};

const audiowave = {
    name: "audiowave", aliases: ["waveform", "wave"], category: "media",
    description: "Generate an audio waveform image.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["audio", "video"], "an audio or video file");
        if (!found) return;
        try {
            await withTempDir("firebox-wave-", async dir => {
                const input = path.join(dir, "input"); const output = path.join(dir, "wave.png");
                await fs.promises.writeFile(input, found.buffer);
                await runFfmpeg(["-i", input, "-filter_complex", "showwavespic=s=1200x300:colors=00c2ff", "-frames:v", "1", output]);
                await sendBuffer(ctx.sock, ctx.jid, ctx.msg, await fs.promises.readFile(output), "image", "✅ Audio waveform generated.", "image/png");
            });
        } catch (error) { await ctx.sock.sendMessage(ctx.jid, { text: `❌ Waveform generation failed: ${error.message}` }, { quoted: ctx.msg }); }
    }
};

const subtitles = {
    name: "subtitles", aliases: ["captionvideo", "subvideo"], category: "media",
    description: "Generate and burn subtitles into a video.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["video"], "a video");
        if (!found) return;
        try {
            await ctx.sock.sendMessage(ctx.jid, { text: "⏳ Transcribing and adding subtitles…" }, { quoted: ctx.msg });
            const data = await transcribeVideo(found.buffer, "mp4", true);
            const segments = Array.isArray(data.segments) && data.segments.length ? data.segments : [{ start: 0, end: 3600, text: data.text || "" }];
            await withTempDir("firebox-subtitles-", async dir => {
                const input = path.join(dir, "input.mp4"); const srt = path.join(dir, "captions.srt"); const output = path.join(dir, "subtitled.mp4");
                await fs.promises.writeFile(input, found.buffer);
                const stamp = seconds => { const ms = Math.round((Number(seconds) || 0) * 1000); const h = Math.floor(ms / 3600000); const m = Math.floor((ms % 3600000) / 60000); const s = Math.floor((ms % 60000) / 1000); return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`; };
                const contents = segments.map((seg, i) => `${i + 1}\n${stamp(seg.start)} --> ${stamp(seg.end)}\n${String(seg.text || "").replace(/\r?\n/g, " ")}\n`).join("\n");
                await fs.promises.writeFile(srt, contents);
                await runFfmpeg(["-i", input, "-vf", `subtitles=${srt}`, "-c:a", "copy", "-c:v", "libx264", "-preset", "veryfast", output]);
                await sendBuffer(ctx.sock, ctx.jid, ctx.msg, await fs.promises.readFile(output), "video", "✅ Subtitles added.");
            });
        } catch (error) { await ctx.sock.sendMessage(ctx.jid, { text: `❌ Subtitle generation failed: ${error.message}` }, { quoted: ctx.msg }); }
    }
};

const thumbnail = {
    name: "thumbnail", aliases: ["thumb", "videothumb"], category: "media",
    description: "Generate a thumbnail from a video.",
    execute: ctx => processFfmpeg(ctx, ["video"], "image", "✅ Video thumbnail generated.", (input, output) => ["-ss", "00:00:01", "-i", input, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "2", output], "mp4")
};

const videoinfo = {
    name: "videoinfo", aliases: ["mediainfo", "videodetails"], category: "media",
    description: "Display video metadata.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["video"], "a video");
        if (!found) return;
        try {
            await withTempDir("firebox-info-", async dir => {
                const input = path.join(dir, "input.mp4"); await fs.promises.writeFile(input, found.buffer);
                const data = await probe(input); const stream = data.streams?.find(s => s.codec_type === "video") || {}; const audio = data.streams?.find(s => s.codec_type === "audio");
                const duration = Number(data.format?.duration || 0); const size = Number(data.format?.size || found.buffer.length);
                const text = `🎞️ *VIDEO INFORMATION*\n\n📐 *Resolution:* ${stream.width || "?"}×${stream.height || "?"}\n🎬 *Video codec:* ${stream.codec_name || "?"}\n🎞️ *FPS:* ${stream.r_frame_rate || "?"}\n🔊 *Audio:* ${audio ? `${audio.codec_name || "?"} (${audio.sample_rate || "?"} Hz)` : "None"}\n⏱️ *Duration:* ${duration.toFixed(2)} seconds\n💾 *Size:* ${formatBytes(size)}`;
                await ctx.sock.sendMessage(ctx.jid, { text }, { quoted: ctx.msg });
            });
        } catch (error) { await ctx.sock.sendMessage(ctx.jid, { text: `❌ Could not inspect the video: ${error.message}` }, { quoted: ctx.msg }); }
    }
};

const mergeaudio = {
    name: "mergeaudio", aliases: ["addaudio", "videomusic"], category: "media",
    description: "Add an audio URL to a replied video.",
    execute: async ctx => {
        const found = await requireMedia(ctx, ["video"], "a video");
        if (!found) return;
        const url = ctx.args[0];
        if (!url || !/^https?:\/\//i.test(url)) return ctx.sock.sendMessage(ctx.jid, { text: "⚠️ Usage: reply to a video with `.mergeaudio <audio-url>`" }, { quoted: ctx.msg });
        try {
            const response = await axios.get(url, { responseType: "arraybuffer", timeout: 60000, maxContentLength: 32 * 1024 * 1024 });
            await withTempDir("firebox-merge-", async dir => {
                const video = path.join(dir, "video.mp4"); const audio = path.join(dir, "audio"); const output = path.join(dir, "merged.mp4");
                await fs.promises.writeFile(video, found.buffer); await fs.promises.writeFile(audio, Buffer.from(response.data));
                await runFfmpeg(["-i", video, "-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-shortest", "-movflags", "+faststart", output]);
                await sendBuffer(ctx.sock, ctx.jid, ctx.msg, await fs.promises.readFile(output), "video", "✅ Audio merged into the video.");
            });
        } catch (error) { await ctx.sock.sendMessage(ctx.jid, { text: `❌ Audio merge failed: ${error.message}` }, { quoted: ctx.msg }); }
    }
};

module.exports = { removebg, enhance, upscale, compress, blur, crop, resize, transcribevideo, videogif, audiowave, subtitles, thumbnail, videoinfo, mergeaudio };
