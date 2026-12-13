import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { lookup as mimeLookup } from 'mime-types';
import config from '../config.js';
import { callDeeperSeeker } from './deeperseeker.js';
import { callGemini } from './gemini.js';
import { webSearch, fetchWebPage } from './ai-web-tools.js';
import { plugins } from './hot-reload.js';
import { processAuth } from '../middlewares/auth.js';
import { validatePlugin } from '../middlewares/validator.js';

const execAsync = promisify(exec);

const MAX_AGENT_STEPS = 6;
const MAX_OUTPUT_CHARS = 6000;

// Daftar command bot yang dilarang dieksekusi oleh AI untuk mencegah rekursi atau penyalahgunaan hak akses
const FORBIDDEN_BOT_COMMANDS = new Set([
    'eval', 'exec', 'delprem', 'addprem', 'backup', 'debug',
    'enable', 'disable', 'on', 'off', 'restart', 'update',
    'ai', 'agent', 'deeperseeker', 'deepseek', 'gemini', 'nexure',
    'clear', 'aiclear', 'resetai'
]);

// Daftar pola perintah shell destruktif yang diblokir demi keamanan server
const BLOCKED_COMMAND_PATTERNS = [
    /\brm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+|-[a-zA-Z]*r[a-zA-Z]*\s+)*(\/|\/\*|\.\.)\s*$/i,
    /\brm\s+-rf\s+\/(\s|$)/i,
    /\bmkfs(\.[a-z0-9]+)?\b/i,
    /\bdd\s+if=\/dev\/(zero|random|urandom)\s+of=\/dev\/[hs]d/i,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    /\b(format|diskpart)\s+[a-z]:/i
];

function stripAnsi(text) {
    if (!text) return '';
    return String(text).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

function truncateText(text, maxChars = MAX_OUTPUT_CHARS) {
    if (!text) return '';
    const str = stripAnsi(text);
    if (str.length <= maxChars) return str;
    return `${str.slice(0, maxChars)}\n... [output dipotong, total ${str.length} karakter]`;
}

function buildFallbackActionSummary(executedSteps, errorMsg) {
    const lines = ['Aksi di server sudah dijalankan ya Kak~ (˶˃ ᵕ ˂˶) ✨', ''];
    for (const step of executedSteps) {
        const out = step.output || {};
        const statusIcon = out.error || out.success === false ? '⚠️' : '✅';
        lines.push(`${statusIcon} *${step.name}*`);
        if (out.stdout && out.stdout !== '(kosong)') {
            lines.push('```' + truncateText(out.stdout, 1200) + '```');
        } else if (out.stderr) {
            lines.push('```' + truncateText(out.stderr, 800) + '```');
        } else if (out.error) {
            lines.push(`• Error: ${out.error}`);
        } else {
            lines.push('• Selesai dijalankan.');
        }
    }
    if (errorMsg) {
        lines.push(`\n_(Catatan: AI gagal merangkum otomatis: ${errorMsg})_`);
    }
    return lines.join('\n').trim();
}

function resolveSafePath(targetPath = '.') {
    if (!targetPath || targetPath === '.') return process.cwd();
    return path.isAbsolute(targetPath) ? targetPath : path.resolve(process.cwd(), targetPath);
}

/**
 * Tool publik yang aman digunakan untuk semua pengguna (Web Search, Fetch URL, & Eksekusi Command Bot)
 */
const PUBLIC_TOOLS = {
    async web_search({ query, maxResults = 5 }) {
        return await webSearch({ query, maxResults });
    },

    async fetch_webpage({ url }) {
        return await fetchWebPage({ url });
    },

    async run_bot_command({ command }, ctx) {
        if (!command || typeof command !== 'string') {
            return { error: 'Parameter command wajib diisi (contoh: ".tiktok https://...").' };
        }
        if (!ctx?.sock || !ctx?.m || !ctx?.msgData) {
            return { error: 'Konteks WhatsApp tidak tersedia untuk menjalankan command bot.' };
        }

        const cleaned = command.trim().replace(/^[.!#/]+/, '');
        const parts = cleaned.split(/\s+/);
        const cmdName = (parts[0] || '').toLowerCase();
        const args = parts.slice(1);

        if (!cmdName) {
            return { error: 'Nama command kosong.' };
        }

        if (FORBIDDEN_BOT_COMMANDS.has(cmdName)) {
            return { error: `Command ".${cmdName}" tidak diizinkan untuk dieksekusi otomatis oleh AI.` };
        }

        const targetPlugin = plugins.find((p) => p.command && p.command.includes(cmdName));
        if (!targetPlugin) {
            return { error: `Command ".${cmdName}" tidak ditemukan di daftar plugin bot.` };
        }

        try {
            const clonedMsgData = {
                ...ctx.msgData,
                commandName: cmdName,
                args,
                messageContent: `.${cmdName}${args.length ? ' ' + args.join(' ') : ''}`
            };

            const { user, group, setting } = await processAuth(ctx.sock, clonedMsgData);
            const isValid = await validatePlugin(ctx.sock, ctx.m, clonedMsgData, user, group, targetPlugin, setting);
            if (!isValid) {
                if (targetPlugin.isAdmin && !clonedMsgData.isAdmin && !user?.isOwner) {
                    return { success: false, message: `Gagal: Pengirim bukan Admin grup untuk menjalankan .${cmdName}.` };
                }
                if (targetPlugin.isBotAdmin && !clonedMsgData.isBotAdmin) {
                    return { success: false, message: `Gagal: Bot belum berstatus Admin grup untuk menjalankan .${cmdName}.` };
                }
                return { success: false, message: `Pengguna tidak memenuhi syarat izin/limit untuk menjalankan .${cmdName}.` };
            }

            await targetPlugin.execute(ctx.sock, ctx.m, clonedMsgData, user, group, plugins);
            return { success: true, executed: `.${cmdName}`, args };
        } catch (err) {
            return { error: `Gagal menjalankan .${cmdName}: ${err.message}` };
        }
    }
};

/**
 * Tool server khusus Owner Bot
 */
const OWNER_SERVER_TOOLS = {
    async run_command({ command, cwd, timeoutMs = 30000 }) {
        if (!command || typeof command !== 'string') {
            return { error: 'Parameter command wajib diisi.' };
        }

        for (const pattern of BLOCKED_COMMAND_PATTERNS) {
            if (pattern.test(command)) {
                return { error: 'Perintah diblokir oleh sistem keamanan karena berpotensi merusak sistem secara permanen.' };
            }
        }

        const workDir = cwd ? resolveSafePath(cwd) : process.cwd();
        const timeout = Math.min(Math.max(Number(timeoutMs) || 30000, 1000), 60000);

        try {
            const { stdout, stderr } = await execAsync(command, {
                cwd: workDir,
                timeout,
                maxBuffer: 1024 * 1024 * 2,
                env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }
            });

            return {
                success: true,
                cwd: workDir,
                stdout: truncateText(stdout?.trim() || '(kosong)'),
                stderr: stderr?.trim() ? truncateText(stderr.trim()) : ''
            };
        } catch (err) {
            return {
                success: false,
                cwd: workDir,
                exitCode: err.code ?? 1,
                stdout: truncateText(err.stdout?.trim() || ''),
                stderr: truncateText(err.stderr?.trim() || err.message)
            };
        }
    },

    async get_server_status() {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const cpus = os.cpus();
        const procMem = process.memoryUsage();

        const toMB = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
        const toGB = (bytes) => `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;

        const formatUptime = (sec) => {
            const d = Math.floor(sec / 86400);
            const h = Math.floor((sec % 86400) / 3600);
            const m = Math.floor((sec % 3600) / 60);
            return `${d}h ${h}j ${m}m`;
        };

        return {
            hostname: os.hostname(),
            platform: `${os.platform()} (${os.release()}) ${os.arch()}`,
            cwd: process.cwd(),
            nodeVersion: process.version,
            cpuModel: cpus?.[0]?.model || 'Unknown',
            cpuCores: cpus?.length || 0,
            loadAvg: os.loadavg(),
            ram: {
                total: toGB(totalMem),
                used: toGB(usedMem),
                free: toGB(freeMem),
                usedPercent: `${((usedMem / totalMem) * 100).toFixed(1)}%`
            },
            botProcessMemory: {
                rss: toMB(procMem.rss),
                heapUsed: toMB(procMem.heapUsed),
                heapTotal: toMB(procMem.heapTotal)
            },
            systemUptime: formatUptime(os.uptime()),
            botUptime: formatUptime(process.uptime())
        };
    },

    async read_file({ path: filePath, startLine = 1, endLine = 200 }) {
        if (!filePath) return { error: 'Parameter path wajib diisi.' };
        const fullPath = resolveSafePath(filePath);
        try {
            const raw = await fs.readFile(fullPath, 'utf-8');
            const lines = raw.split(/\r?\n/);
            const start = Math.max(1, Number(startLine) || 1);
            const end = Math.min(lines.length, Number(endLine) || start + 199);
            const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n');

            return {
                path: fullPath,
                totalLines: lines.length,
                showing: `${start}-${end}`,
                content: truncateText(slice)
            };
        } catch (err) {
            return { error: `Gagal membaca file ${fullPath}: ${err.message}` };
        }
    },

    async write_file({ path: filePath, content }) {
        if (!filePath || content === undefined) {
            return { error: 'Parameter path dan content wajib diisi.' };
        }
        const fullPath = resolveSafePath(filePath);
        try {
            await fs.mkdir(path.dirname(fullPath), { recursive: true });
            await fs.writeFile(fullPath, String(content), 'utf-8');
            return { success: true, path: fullPath, bytes: Buffer.byteLength(String(content), 'utf-8') };
        } catch (err) {
            return { error: `Gagal menulis file ${fullPath}: ${err.message}` };
        }
    },

    async list_dir({ path: dirPath = '.' }) {
        const fullPath = resolveSafePath(dirPath);
        try {
            const entries = await fs.readdir(fullPath, { withFileTypes: true });
            const items = entries.slice(0, 100).map((e) => ({
                name: e.name,
                type: e.isDirectory() ? 'dir' : 'file'
            }));
            return {
                path: fullPath,
                totalItems: entries.length,
                items
            };
        } catch (err) {
            return { error: `Gagal membaca direktori ${fullPath}: ${err.message}` };
        }
    },

    async search_files({ query, dir = '.' }) {
        if (!query) return { error: 'Parameter query wajib diisi.' };
        const baseDir = resolveSafePath(dir);
        const results = [];
        const ignoreDirs = new Set(['node_modules', '.git', 'session', 'sessions', 'sessions_ai', 'dist']);

        async function walk(currentDir, depth = 0) {
            if (depth > 4 || results.length >= 40) return;
            let entries;
            try {
                entries = await fs.readdir(currentDir, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                if (results.length >= 40) break;
                if (entry.isDirectory()) {
                    if (!ignoreDirs.has(entry.name)) {
                        await walk(path.join(currentDir, entry.name), depth + 1);
                    }
                } else if (/\.(js|ts|json|md|env|yml|yaml|txt|sql|py|sh|bat)$/i.test(entry.name)) {
                    const filePath = path.join(currentDir, entry.name);
                    try {
                        const stat = await fs.stat(filePath);
                        if (stat.size > 512 * 1024) continue;
                        const content = await fs.readFile(filePath, 'utf-8');
                        const lines = content.split(/\r?\n/);
                        for (let i = 0; i < lines.length; i++) {
                            if (lines[i].toLowerCase().includes(query.toLowerCase())) {
                                results.push({
                                    file: path.relative(process.cwd(), filePath),
                                    line: i + 1,
                                    preview: lines[i].trim().slice(0, 140)
                                });
                                if (results.length >= 40) break;
                            }
                        }
                    } catch { }
                }
            }
        }

        await walk(baseDir);
        return { query, baseDir, matches: results };
    },

    async send_file_to_chat({ path: filePath, paths, caption = '', asDocument = false }, ctx) {
        if (!ctx?.sock || !ctx?.remoteJid) return { error: 'Konteks WhatsApp tidak tersedia.' };

        const targetPaths = Array.isArray(paths) && paths.length > 0
            ? paths
            : (filePath ? [filePath] : []);

        if (targetPaths.length === 0) {
            return { error: 'Parameter path atau paths wajib diisi.' };
        }

        const sentFiles = [];
        const errors = [];

        for (const target of targetPaths.slice(0, 10)) {
            const fullPath = resolveSafePath(target);
            try {
                const stat = await fs.stat(fullPath);
                if (stat.isDirectory()) {
                    errors.push(`${target}: merupakan folder, bukan file.`);
                    continue;
                }
                if (stat.size > 50 * 1024 * 1024) {
                    errors.push(`${target}: ukuran file > 50 MB.`);
                    continue;
                }

                const buffer = await fs.readFile(fullPath);
                const fileName = path.basename(fullPath);
                const mimetype = mimeLookup(fileName) || 'application/octet-stream';
                const ext = path.extname(fileName).toLowerCase();
                const fileCaption = caption || `File dari server: ${fileName}`;

                if (!asDocument && ['.jpg', '.jpeg', '.png'].includes(ext)) {
                    await ctx.sock.sendMessage(ctx.remoteJid, {
                        image: buffer,
                        mimetype,
                        caption: fileCaption
                    }, { quoted: ctx.m });
                } else if (!asDocument && ['.mp4', '.mov', '.mkv'].includes(ext)) {
                    await ctx.sock.sendMessage(ctx.remoteJid, {
                        video: buffer,
                        mimetype,
                        caption: fileCaption
                    }, { quoted: ctx.m });
                } else {
                    await ctx.sock.sendMessage(ctx.remoteJid, {
                        document: buffer,
                        fileName,
                        mimetype,
                        caption: fileCaption
                    }, { quoted: ctx.m });
                }

                sentFiles.push({ file: fileName, sizeBytes: stat.size });
            } catch (err) {
                errors.push(`${target}: ${err.message}`);
            }
        }

        return {
            success: sentFiles.length > 0,
            sentCount: sentFiles.length,
            sentFiles,
            errors: errors.length > 0 ? errors : undefined
        };
    }
};

/**
 * Membangun daftar ringkas seluruh plugin command yang sedang aktif secara dinamis dari hot-reload
 * agar AI selalu tahu fitur terbaru tanpa perlu menulis manual di instruksi.
 * @param {boolean} isOwner
 */
function getDynamicBotCommandsList(isOwner = false) {
    const lines = [];
    for (const p of plugins) {
        if (!Array.isArray(p.command) || p.command.length === 0) continue;
        if (p.isOwner && !isOwner) continue;
        const primary = p.command[0];
        if (!primary || FORBIDDEN_BOT_COMMANDS.has(primary)) continue;
        const aliases = p.command.slice(1, 3).map((c) => `.${c}`).join(', ');
        const desc = (p.description || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        lines.push(`• .${primary}${aliases ? ` (${aliases})` : ''}${desc ? `: ${desc}` : ''}`);
    }
    return lines.length > 0 ? lines.join('\n') : '(Daftar plugin belum dimuat)';
}

/**
 * Instruksi tool untuk disisipkan ke system prompt sesuai hak akses (Publik vs Owner)
 * @param {boolean} isOwner
 */
export function getAgentSystemInstructions(isOwner = false) {
    const commandCatalog = getDynamicBotCommandsList(isOwner);

    const publicSection = `
KEMAMPUAN TOOL PINTAR (WEB & BOT COMMAND):
Kamu punya akses ke tool nyata berikut jika dibutuhkan:
1. web_search({"query": "...", "maxResults": 5}) -> Cari informasi terbaru di internet (berita, cuaca, kurs, fakta terkini, dll).
2. fetch_webpage({"url": "https://..."}) -> Buka dan baca isi teks dari sebuah link/URL halaman web.
3. run_bot_command({"command": ".namacommand argumen"}) -> Jalankan fitur plugin bot WhatsApp di bawah ini secara langsung sesuai permintaan pengguna:
${commandCatalog}`;

    const ownerSection = isOwner ? `

MODE AI AGENT SERVER (AKTIF — KHUSUS OWNER):
Sebagai Owner Utama, kamu juga memiliki akses penuh ke server tempat bot berjalan (OS: ${os.platform()}, CWD: ${process.cwd()}). JANGAN mengarang hasil — gunakan tool berikut:
4. get_server_status({}) -> Cek hostname, OS, CPU, RAM, uptime server, dan memori bot.
5. run_command({"command": "...", "cwd": "...", "timeoutMs": 30000}) -> Jalankan perintah terminal/shell di server.
6. read_file({"path": "...", "startLine": 1, "endLine": 200}) -> Baca isi file di server.
7. write_file({"path": "...", "content": "..."}) -> Buat atau timpa file di server.
8. list_dir({"path": "."}) -> Lihat daftar file & folder di server.
9. search_files({"query": "...", "dir": "."}) -> Cari kata/teks di dalam project server.
10. send_file_to_chat({"paths": ["file1", "file2"], "caption": "..."}) -> Kirim 1 atau banyak file/foto sekaligus dari server ke chat WhatsApp ini (isi "paths" dengan array semua file yang diminta agar terkirim semua sekaligus, atau "path" untuk 1 file).` : `

BATASAN KEAMANAN SERVER (PENGGUNA NON-OWNER):
- Pengguna saat ini BUKAN Owner Bot. Kamu TIDAK memiliki akses ke server, terminal, PM2, folder/file sistem (seperti tmp, .env, logs, config), maupun mengirim file dari server untuk pengguna ini.
- Untuk obrolan biasa atau menanggapi topik diskusi sebelumnya, layani seperti biasa dengan ramah.
- NAMUN, jika pengguna ini meminta mengeksekusi sesuatu di server, mengecek/merestart server, melihat isi folder/file server, atau meminta dikirimkan file/foto dari folder server (meskipun sebelumnya ada di riwayat thread Owner), DILARANG KERAS mengiyakan atau berpura-pura mengirim! TOLAK dengan tegas & sopan bahwa akses serta eksekusi server hanya khusus untuk Owner.`;

    return `${publicSection}${ownerSection}

ATURAN PEMANGGILAN TOOL:
- Hanya panggil tool jika pertanyaan memang membutuhkan data internet real-time, membuka URL, menjalankan fitur bot, atau aksi server (jika hanya ngobrol biasa atau pertanyaan pengetahuan umum, jawab langsung tanpa tool).
- Saat memanggil tool, balas HANYA dengan blok XML berikut (boleh menyertakan lebih dari satu blok <tool_call> jika ada beberapa aksi yang perlu dijalankan sekaligus):
<tool_call>
{"name": "nama_tool", "arguments": {"param": "nilai"}}
</tool_call>
- Setelah tool dieksekusi, kamu akan menerima hasilnya dalam blok <tool_result>...</tool_result>.
- Jika pengguna meminta mengirim lebih dari 1 file, pastikan SEMUA file yang diminta dikirim semuanya (pakai parameter "paths": [...] di send_file_to_chat) sebelum menyatakan selesai.
- Maksimal ${MAX_AGENT_STEPS} langkah per giliran. Setelah informasi cukup (atau command bot sudah berhasil dieksekusi), berikan jawaban akhir yang ramah dengan gaya Nexure-Bot!`.trim();
}

/**
 * Mengekstrak satu atau lebih pemanggilan tool dari respon teks AI
 */
function parseToolCalls(responseText) {
    if (!responseText || typeof responseText !== 'string') return [];

    const calls = [];
    const matches = responseText.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi);

    for (const match of matches) {
        let jsonStr = match[1].trim();
        jsonStr = jsonStr.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

        try {
            const parsed = JSON.parse(jsonStr);
            if (parsed && typeof parsed.name === 'string') {
                calls.push({
                    name: parsed.name.trim(),
                    arguments: parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {}
                });
            }
        } catch (err) {
            console.warn('[AIAgent] Gagal parse JSON tool_call:', err.message);
        }
    }

    return calls;
}

/**
 * Memanggil DeeperSeeker dengan fallback otomatis ke Gemini jika DeeperSeeker gagal/sibuk,
 * sehingga loop tool-calling tetap berjalan mulus di provider mana pun.
 */
async function callWithFallback({ messages, systemPrompt, think = false, inlineMedia = null }) {
    // Jika ada lampiran audio/video dan Gemini API tersedia, gunakan Gemini dulu agar audio/video bisa didengar/ditonton,
    // lalu jika gagal atau tidak ada Gemini API key, tetap lanjut ke DeeperSeeker (bisa menjalankan tool konversi seperti .tomp3 / .sa)
    if (inlineMedia && config.GEMINI_API_KEY) {
        try {
            const geminiContents = messages.map((msg, idx) => {
                const role = msg.role === 'assistant' ? 'model' : 'user';
                const parts = Array.isArray(msg.content)
                    ? msg.content.map((c) => ({ text: c.type === 'text' ? (c.text || '') : '' })).filter(p => p.text)
                    : [{ text: String(msg.content || '') }];
                if (idx === messages.length - 1 && role === 'user' && inlineMedia.data) {
                    parts.unshift({ inlineData: { mimeType: inlineMedia.mimeType, data: inlineMedia.data } });
                }
                return { role, parts: parts.length ? parts : [{ text: '' }] };
            });

            return await callGemini({
                contents: geminiContents,
                systemInstruction: systemPrompt,
                temperature: 0.7,
                maxTokens: 1500
            });
        } catch (gemErr) {
            console.warn('[AIAgent] Gemini audio/video gagal, lanjut ke DeeperSeeker:', gemErr.message);
        }
    }

    try {
        return await callDeeperSeeker({
            messages,
            systemPrompt,
            think
        });
    } catch (deeperErr) {
        if (!config.GEMINI_API_KEY) {
            throw deeperErr;
        }
        console.warn('[AIAgent] DeeperSeeker gagal, fallback ke Gemini:', deeperErr.message);

        const geminiContents = messages.map((msg) => {
            const role = msg.role === 'assistant' ? 'model' : 'user';
            if (Array.isArray(msg.content)) {
                const parts = [];
                for (const c of msg.content) {
                    if (c.type === 'text' && c.text) {
                        parts.push({ text: c.text });
                    } else if (c.type === 'image_url' && c.image_url?.url?.startsWith('data:')) {
                        const match = c.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
                        if (match) {
                            parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
                        }
                    }
                }
                return { role, parts: parts.length ? parts : [{ text: '' }] };
            }
            return { role, parts: [{ text: String(msg.content || '') }] };
        });

        return await callGemini({
            contents: geminiContents,
            systemInstruction: systemPrompt,
            temperature: 0.7,
            maxTokens: 1500
        });
    }
}

/**
 * Menjalankan ReAct Agent Loop bersama DeeperSeeker (dan fallback Gemini)
 */
export async function runAgentLoop({
    prompt,
    imgUrl = null,
    inlineMedia = null,
    history = [],
    systemPrompt,
    think = false,
    isOwner = false,
    sock,
    m,
    msgData,
    remoteJid
}) {
    const messages = [];

    for (const item of history) {
        const role = item.role === 'model' ? 'assistant' : 'user';
        const content = Array.isArray(item.parts)
            ? item.parts.map((p) => p.text || '').join('\n').trim()
            : (item.content || '');
        if (content) {
            messages.push({ role, content });
        }
    }

    if (imgUrl) {
        messages.push({
            role: 'user',
            content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: imgUrl } }
            ]
        });
    } else {
        messages.push({ role: 'user', content: prompt });
    }

    const executedSteps = [];

    for (let step = 1; step <= MAX_AGENT_STEPS; step++) {
        if (sock && remoteJid) {
            sock.sendPresenceUpdate('composing', remoteJid).catch(() => { });
        }

        let aiText;
        try {
            aiText = await callWithFallback({
                messages,
                systemPrompt,
                think: step === 1 ? think : false,
                inlineMedia: step === 1 ? inlineMedia : null
            });
        } catch (aiErr) {
            // Jika sudah ada aksi yang berhasil dijalankan sebelumnya (misal restart pm2),
            // coba retry sebentar lalu kirim ringkasan langsung agar tidak diam tanpa balasan
            if (executedSteps.length > 0) {
                console.warn(`[AIAgent] Step ${step} gagal menghubungi AI (${aiErr.message}), mencoba retry 2.5s...`);
                await new Promise((r) => setTimeout(r, 2500));
                try {
                    aiText = await callWithFallback({
                        messages,
                        systemPrompt,
                        think: false
                    });
                } catch (retryErr) {
                    return buildFallbackActionSummary(executedSteps, retryErr.message);
                }
            } else {
                throw aiErr;
            }
        }

        const toolCalls = parseToolCalls(aiText);
        if (toolCalls.length === 0) {
            if (aiText && aiText.trim()) return aiText;
            if (executedSteps.length > 0) return buildFallbackActionSummary(executedSteps);
            return aiText;
        }

        const stepResults = [];
        for (const toolCall of toolCalls) {
            let toolOutput;
            const publicFn = PUBLIC_TOOLS[toolCall.name];
            const ownerFn = OWNER_SERVER_TOOLS[toolCall.name];

            if (publicFn) {
                console.log(`[AIAgent] Step ${step} eksekusi tool publik: ${toolCall.name}`, toolCall.arguments);
                toolOutput = await publicFn(toolCall.arguments, { sock, m, msgData, remoteJid });
            } else if (ownerFn) {
                if (!isOwner) {
                    toolOutput = { error: `Akses ditolak: Tool "${toolCall.name}" hanya tersedia untuk Owner Bot.` };
                } else {
                    console.log(`[AIAgent] Step ${step} eksekusi tool owner: ${toolCall.name}`, toolCall.arguments);
                    toolOutput = await ownerFn(toolCall.arguments, { sock, m, msgData, remoteJid });
                }
            } else {
                toolOutput = { error: `Tool "${toolCall.name}" tidak dikenal.` };
            }

            executedSteps.push({
                name: toolCall.name,
                arguments: toolCall.arguments,
                output: toolOutput
            });
            stepResults.push(`<tool_result name="${toolCall.name}">\n${truncateText(JSON.stringify(toolOutput, null, 2))}\n</tool_result>`);
        }

        messages.push({ role: 'assistant', content: aiText });
        messages.push({
            role: 'user',
            content: `${stepResults.join('\n\n')}\n\nGunakan hasil tool di atas untuk melanjutkan atau memberikan jawaban akhir yang rapi.`
        });
    }

    messages.push({
        role: 'user',
        content: 'Batas langkah eksekusi tercapai. JANGAN panggil tool lagi. Segera berikan ringkasan dan jawaban akhir kepada pengguna berdasarkan hasil yang sudah diperoleh.'
    });

    try {
        const finalReply = await callWithFallback({
            messages,
            systemPrompt,
            think: false
        });

        const cleanedFinal = String(finalReply || '').replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '').trim();
        return cleanedFinal || buildFallbackActionSummary(executedSteps);
    } catch (finalErr) {
        if (executedSteps.length > 0) {
            return buildFallbackActionSummary(executedSteps, finalErr.message);
        }
        throw finalErr;
    }
}
