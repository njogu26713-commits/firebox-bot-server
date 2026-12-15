const axios = require('axios');
const yts = require('yt-search');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const bundledBin = name => path.join(__dirname, '..', 'bin', name);
const YTDLP_BIN = process.env.YTDLP_PATH || (fs.existsSync(bundledBin('yt-dlp')) ? bundledBin('yt-dlp') : 'yt-dlp');
const YOUTUBE_COOKIES_FILE = process.env.YOUTUBE_COOKIES_FILE || process.env.YTDLP_COOKIES_FILE || '';
const YTDLP_COOKIES_FROM_BROWSER = (process.env.YTDLP_COOKIES_FROM_BROWSER || '').trim();

async function prepareYoutubeCookies(workDir) {
    if (YOUTUBE_COOKIES_FILE && fs.existsSync(YOUTUBE_COOKIES_FILE)) return YOUTUBE_COOKIES_FILE;
    const encoded = process.env.YOUTUBE_COOKIES_BASE64 || process.env.YTDLP_COOKIES_BASE64 || '';
    if (!encoded) return null;
    const cookiePath = path.join(workDir, 'youtube-cookies.txt');
    await fs.promises.writeFile(cookiePath, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    return cookiePath;
}
function findFfmpeg() {
    const configured = process.env.FFMPEG_PATH;
    const bundled = bundledBin('ffmpeg');
    if (configured) return configured;
    if (fs.existsSync(bundled) && fs.existsSync(bundledBin('ffprobe'))) return bundled;
    try {
        execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
        execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
        return 'ffmpeg';
    } catch (_) {
        return null;
    }
}

// Railway's Docker image normally provides ffmpeg system-wide, but keep a
// no-postprocessing fallback for deployments where it is not installed.
const FFMPEG_BIN = findFfmpeg();
const MAX_MEDIA_BYTES = 48 * 1024 * 1024;

const AXIOS_OPTS = {
    timeout: 60000,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*'
    }
};

const mediaApi = {
    /**
     * Search for videos on YouTube
     */
    async ytSearch(query) {
        try {
            const search = await yts(query);
            return search.videos.length > 0 ? search.videos : null;
        } catch (error) {
            console.error('ytSearch error:', error);
            return null;
        }
    },

    /**
     * Download YouTube media locally with yt-dlp and ffmpeg.
     * Local extraction avoids the unreliable third-party converter APIs that
     * are commonly blocked or unavailable from Railway IPs.
     * @param {string} url YouTube URL
     * @param {{ type?: 'audio'|'video' }} options
     */
    async ytDownload(url, options = {}) {
        const type = options.type === 'video' ? 'video' : 'audio';
        const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'firebox-yt-'));
        const outputTemplate = path.join(workDir, 'media.%(ext)s');
        const cookiesPath = await prepareYoutubeCookies(workDir);
        const format = type === 'video'
            // Do not require a particular container. YouTube often exposes
            // video-only WebM streams, so yt-dlp must be allowed to combine
            // the best available video and audio streams before converting to
            // MP4 with ffmpeg.
            ? (FFMPEG_BIN ? 'bestvideo[height<=480]+bestaudio/best[height<=480]/best' : 'best[height<=480]/best')
            // Prefer M4A audio, then any audio-only stream. Some videos expose
            // only a combined audio/video format; when ffmpeg is available,
            // let yt-dlp select that as a final fallback so `-x` can extract
            // its audio instead of failing with “Requested format is not available”.
            : (FFMPEG_BIN
                ? 'bestaudio[ext=m4a]/bestaudio/best[ext=m4a]/best'
                : 'bestaudio[ext=m4a]/bestaudio');
        const args = [
            '--no-playlist',
            '--no-warnings',
            '--no-progress',
            '--force-ipv4',
            '--js-runtimes', 'node',
            '--extractor-args', 'youtube:player_client=android,web',
            '--retries', '2',
            '--fragment-retries', '2',
            '--print', 'after_move:title',
            '-f', format,
            '-o', outputTemplate,
        ];
        if (type === 'audio' && FFMPEG_BIN) {
            args.push('-x', '--audio-format', 'mp3', '--audio-quality', '5');
        } else if (type === 'video' && FFMPEG_BIN) {
            args.push('--merge-output-format', 'mp4');
        }
        if (FFMPEG_BIN && path.isAbsolute(FFMPEG_BIN)) args.push('--ffmpeg-location', path.dirname(FFMPEG_BIN));
        if (cookiesPath) args.push('--cookies', cookiesPath);
        else if (YTDLP_COOKIES_FROM_BROWSER) args.push('--cookies-from-browser', YTDLP_COOKIES_FROM_BROWSER);
        args.push(url);

        try {
            const { stdout } = await execFileAsync(YTDLP_BIN, args, {
                timeout: 150000,
                maxBuffer: 1024 * 1024,
            });
            const expectedExtension = type === 'video' ? 'mp4' : (FFMPEG_BIN ? 'mp3' : 'm4a');
            const mediaPath = path.join(workDir, `media.${expectedExtension}`);
            const stat = await fs.promises.stat(mediaPath);
            if (stat.size > MAX_MEDIA_BYTES) {
                throw new Error(`The ${type} is too large to send on WhatsApp.`);
            }
            const buffer = await fs.promises.readFile(mediaPath);
            const title = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || 'YouTube media';
            return { buffer, title, type, mimetype: type === 'audio' && !FFMPEG_BIN ? 'audio/mp4' : (type === 'audio' ? 'audio/mpeg' : 'video/mp4') };
        } catch (error) {
            const details = String(error.stderr || error.message || '');
            if (/sign in to confirm|not a bot|cookies-from-browser/i.test(details) && !cookiesPath) {
                console.error(`yt-dlp ${type} download blocked by YouTube. Configure YOUTUBE_COOKIES_FILE or YOUTUBE_COOKIES_BASE64.`);
            } else {
                console.error(`yt-dlp ${type} download error:`, details);
            }
            return null;
        } finally {
            await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
    },

    /**
     * Download a public social-media video with the local yt-dlp binary.
     * Used as a fallback when a third-party API is unavailable.
     */
    async ytDlpSocialDownload(url) {
        const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'firebox-social-'));
        const outputTemplate = path.join(workDir, 'media.%(ext)s');
        const args = [
            '--no-playlist', '--no-warnings', '--no-progress', '--force-ipv4',
            '--js-runtimes', 'node', '--retries', '2', '--fragment-retries', '2',
            '--print', 'after_move:title', '-f', 'best[ext=mp4]/best',
            '-o', outputTemplate, url
        ];
        try {
            const { stdout } = await execFileAsync(YTDLP_BIN, args, {
                timeout: 150000,
                maxBuffer: 1024 * 1024,
            });
            const files = (await fs.promises.readdir(workDir)).filter(file => file !== 'media.info.json');
            if (!files.length) throw new Error('yt-dlp returned no media file.');
            const mediaPath = path.join(workDir, files[0]);
            const stat = await fs.promises.stat(mediaPath);
            if (stat.size > MAX_MEDIA_BYTES) throw new Error('Media is too large to send on WhatsApp.');
            const buffer = await fs.promises.readFile(mediaPath);
            const title = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || 'Social media video';
            return { buffer, title, type: 'video' };
        } catch (error) {
            console.error('yt-dlp social download error:', error.stderr || error.message);
            return null;
        } finally {
            await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
    },

    /**
     * Download Facebook video
     */
    async facebookDownload(url) {
        try {
            const { data } = await axios.get(`https://api.siputzx.my.id/api/d/facebook?url=${encodeURIComponent(url)}`, AXIOS_OPTS);
            if (data.status && data.data) {
                const videoUrl = data.data.hd || data.data.sd || data.data.urls?.[0]?.url;
                if (videoUrl) {
                    try {
                        const response = await axios.get(videoUrl, { ...AXIOS_OPTS, responseType: 'arraybuffer' });
                        return { buffer: Buffer.from(response.data), url: videoUrl, title: data.data.title || "Facebook Video" };
                    } catch (e) {
                        return { url: videoUrl, title: data.data.title || "Facebook Video" };
                    }
                }
            }
        } catch (error) {
            console.error('facebookDownload error:', error);
        }
        return this.ytDlpSocialDownload(url);
    },

    /**
     * Download TikTok video (no watermark)
     */
    async tiktokDownload(url) {
        try {
            const { data } = await axios.get(`https://api.siputzx.my.id/api/d/tiktok?url=${encodeURIComponent(url)}`, AXIOS_OPTS);
            if (data.status && data.data?.videoNoWatermark) {
                const videoUrl = data.data.videoNoWatermark;
                try {
                    const response = await axios.get(videoUrl, { ...AXIOS_OPTS, responseType: 'arraybuffer' });
                    return {
                        buffer: Buffer.from(response.data),
                        url: videoUrl,
                        author: data.data.author,
                        title: data.data.title
                    };
                } catch (e) {
                    return { url: videoUrl, author: data.data.author, title: data.data.title };
                }
            }
        } catch (error) {
            console.error('tiktokDownload error:', error);
        }
        return this.ytDlpSocialDownload(url);
    },

    /**
     * Download Instagram media
     */
    async igDownload(url) {
        try {
            const { data } = await axios.get(`https://api.vreden.my.id/api/igdl?url=${encodeURIComponent(url)}`, AXIOS_OPTS);
            if (data.status && data.result && data.result.length > 0) {
                const mediaItems = [];
                for (const item of data.result) {
                    const mediaUrl = item.url || item;
                    try {
                        const response = await axios.get(mediaUrl, { ...AXIOS_OPTS, responseType: 'arraybuffer' });
                        mediaItems.push({
                            buffer: Buffer.from(response.data),
                            url: mediaUrl,
                            isVideo: mediaUrl.includes(".mp4")
                        });
                    } catch (e) {
                        mediaItems.push({ url: mediaUrl, isVideo: mediaUrl.includes(".mp4") });
                    }
                }
                return mediaItems;
            }
        } catch (error) {
            console.error('igDownload error:', error);
        }
        const fallback = await this.ytDlpSocialDownload(url);
        return fallback ? [{ ...fallback, isVideo: true }] : null;
    },

    /**
     * Get lyrics for a song (LRCLIB)
     */
    async getLyrics(query) {
        const queryEncoded = encodeURIComponent(query);
        const sources = [
            // 🔗 Source 1: LRCLIB (Standard / Quality)
            async () => {
                const { data } = await axios.get(`https://lrclib.net/api/search?q=${queryEncoded}`, AXIOS_OPTS);
                if (data && data.length > 0) {
                    const queryLower = query.toLowerCase();
                    let best = data.find(m => m.plainLyrics && (queryLower.includes(m.artistName.toLowerCase()) || queryLower.includes(m.trackName.toLowerCase()))) || data[0];
                    if (best && best.plainLyrics) return { title: best.trackName, artist: best.artistName, lyrics: best.plainLyrics, album: best.albumName };
                }
                throw new Error('LRCLIB: No match');
            },
            // 🔗 Source 2: Vreden (High Reliability)
            async () => {
                const { data } = await axios.get(`https://api.vreden.my.id/api/lyrics?query=${queryEncoded}`, AXIOS_OPTS);
                if (data.status && data.result?.lyrics) return { title: data.result.title, artist: data.result.artist, lyrics: data.result.lyrics };
                throw new Error('Vreden: No match');
            },
            // 🔗 Source 3: Siputzx (Extensive Database)
            async () => {
                const { data } = await axios.get(`https://api.siputzx.my.id/api/s/lyrics?query=${queryEncoded}`, AXIOS_OPTS);
                if (data.status && data.data?.lyrics) return { title: data.data.title, artist: data.data.artist, lyrics: data.data.lyrics };
                throw new Error('Siputzx: No match');
            },
            // 🔗 Source 4: Nabees (Owner's Suite)
            async () => {
                const { data } = await axios.get(`https://api.nabees.online/api/lyrics?q=${queryEncoded}`, AXIOS_OPTS);
                if (data && data.result) return { title: data.result.title || query, artist: data.result.artist || "Unknown", lyrics: data.result.lyrics };
                throw new Error('Nabees: No match');
            }
        ];

        for (const source of sources) {
            try {
                const res = await source();
                if (res && res.lyrics) return res;
            } catch (e) {
                console.warn(`Lyrics Fallback Error: ${e.message}`);
                continue; // Try next source
            }
        }

        return null;
    }
};

module.exports = mediaApi;
