import { exec, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Op } from 'sequelize';
import { lookup as mimeLookup } from 'mime-types';
import config from '../config.js';
import User from '../databases/orm/User.js';
import Group from '../databases/orm/Group.js';
import Setting from '../databases/orm/Setting.js';
import { callDeeperSeeker } from './deeperseeker.js';
import { callGemini } from './gemini.js';
import { webSearch, fetchWebPage } from './ai-web-tools.js';
import { queryChannelMessages, sendChannelMedia, syncChannelHistory, getTrackedChannelInfo } from './channel-archive.js';
import { plugins } from './hot-reload.js';
import { processAuth } from '../middlewares/auth.js';
import { validatePlugin } from '../middlewares/validator.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const MAX_AGENT_STEPS = 12;
const MAX_OUTPUT_CHARS = 10000;
const MAX_LLM_OUTPUT_TOKENS = 4096;
const MAX_CONSECUTIVE_DUPLICATE_CALLS = 2;

// Command bot yang selalu dilarang untuk mencegah rekursi atau eksekusi eval langsung lewat wrapper command
const ALWAYS_FORBIDDEN_BOT_COMMANDS = new Set([
    'eval', 'exec',
    'ai', 'agent', 'deeperseeker', 'deepseek', 'gemini', 'nexure',
    'clear', 'aiclear', 'resetai'
]);

// Command manajemen bot yang dilarang untuk non-Owner (Owner boleh mengeksekusinya via AI)
const OWNER_ONLY_BOT_COMMANDS = new Set([
    'delprem', 'addprem', 'backup', 'debug',
    'enable', 'disable', 'on', 'off', 'restart', 'update'
]);

// Daftar pola perintah shell destruktif yang diblokir demi keamanan server
const BLOCKED_COMMAND_PATTERNS = [
    /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|\/\*|~|\$HOME|\.\.?|\*)\s*($|[;&|])/i,
    /\brm\s+-rf\s+\/(\s|$)/i,
    /\bmkfs(\.[a-z0-9]+)?\b/i,
    /\bdd\s+if=\/dev\/(zero|random|urandom)\s+of=\/dev\/[hs]d/i,
    />\s*\/dev\/[hs]d[a-z]/i,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    /\b(format|diskpart)\s+[a-z]:/i,
    /\b(shutdown|reboot|poweroff|init\s+0|init\s+6)\b/i
];

// Direktori/file kritis yang dilindungi dari penghapusan tidak sengaja via manage_path
const PROTECTED_DELETE_NAMES = new Set(['.git', 'sessions', '.env']);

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

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${d}h ${h}j ${m}m`;
}

function sampleCpuUsagePercent(sampleMs = 150) {
    return new Promise((resolve) => {
        const snapshot = () => os.cpus().reduce((acc, c) => {
            const total = Object.values(c.times).reduce((s, v) => s + v, 0);
            acc.idle += c.times.idle;
            acc.total += total;
            return acc;
        }, { idle: 0, total: 0 });

        const start = snapshot();
        setTimeout(() => {
            const end = snapshot();
            const totalDiff = end.total - start.total;
            const idleDiff = end.idle - start.idle;
            if (totalDiff <= 0) return resolve('0.0%');
            const pct = ((1 - idleDiff / totalDiff) * 100).toFixed(1);
            resolve(`${pct}%`);
        }, sampleMs);
    });
}

async function getDiskStats(targetDir = process.cwd()) {
    try {
        const stats = await fs.statfs(targetDir);
        const total = stats.blocks * stats.bsize;
        const free = stats.bavail * stats.bsize;
        const used = Math.max(0, total - free);
        return {
            path: targetDir,
            total: formatBytes(total),
            used: formatBytes(used),
            free: formatBytes(free),
            usedPercent: total > 0 ? `${((used / total) * 100).toFixed(1)}%` : '0.0%'
        };
    } catch (err) {
        return { error: err.message };
    }
}

async function getPm2ListSafe(timeoutMs = 5000) {
    try {
        const { stdout } = await execFileAsync('pm2', ['jlist'], {
            timeout: timeoutMs,
            maxBuffer: 1024 * 1024 * 2,
            env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }
        });
        const list = JSON.parse(stdout || '[]');
        if (!Array.isArray(list)) return null;
        return list.map((proc) => ({
            pm_id: proc.pm_id,
            name: proc.name,
            pid: proc.pid,
            status: proc.pm2_env?.status || 'unknown',
            restarts: proc.pm2_env?.restart_time ?? 0,
            memory: formatBytes(proc.monit?.memory || 0),
            cpu: `${proc.monit?.cpu ?? 0}%`,
            uptime: proc.pm2_env?.pm_uptime ? formatUptime((Date.now() - proc.pm2_env.pm_uptime) / 1000) : '-',
            isCurrentBot: proc.pid === process.pid
        }));
    } catch {
        return null;
    }
}

function scheduleSelfPm2Action(action, target) {
    const pm2Bin = process.platform === 'win32' ? 'pm2.cmd' : 'pm2';
    setTimeout(() => {
        try {
            const child = spawn(pm2Bin, [action, String(target)], {
                detached: true,
                stdio: 'ignore',
                shell: process.platform === 'win32'
            });
            child.unref();
        } catch (err) {
            console.error('[AIAgent] Gagal menjalankan delayed PM2 action:', err.message);
        }
    }, 2500);
}

function stripToolCallArtifacts(text) {
    if (!text) return '';
    return String(text)
        .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
        .replace(/<tool_call>[\s\S]*$/gi, '')
        .replace(/<tool_result[^>]*>[\s\S]*?<\/tool_result>/gi, '')
        .replace(/<tool_result[^>]*>[\s\S]*$/gi, '')
        .replace(/^\[Aksi dijalankan:[^\n]*\]\s*/gim, '')
        .replace(/^\s*\n{3,}/g, '\n\n')
        .trim();
}

function hasFabricatedToolOutput(text) {
    if (!text || typeof text !== 'string') return false;
    return /<tool_result\b/i.test(text) || /\[Aksi dijalankan:/i.test(text);
}

function buildFallbackActionSummary(executedSteps, errorMsg) {
    const lines = ['Aksi di server sudah dijalankan ya Kak~ (˶˃ ᵕ ˂˶) ✨', ''];
    for (const step of executedSteps) {
        const out = step.output || {};
        const statusIcon = out.error || out.success === false ? '⚠️' : '✅';
        lines.push(`${statusIcon} *${step.name}*`);

        if (out.error) {
            lines.push(`• Error: ${out.error}`);
        } else if (step.name === 'send_file_to_chat') {
            lines.push(`• Terkirim ${out.sentCount || 0} file${out.sentFiles?.length ? ': ' + out.sentFiles.map((f) => f.file).join(', ') : ''}`);
        } else if (step.name === 'send_channel_media') {
            lines.push(`• Terkirim ${out.sentCount || 0} media dari saluran${out.sent?.length ? ': ' + out.sent.map((f) => f.fileName).join(', ') : ''}`);
        } else if (step.name === 'sync_channel_tasks') {
            lines.push(`• Sinkronisasi saluran selesai (${out.added ?? 0} pesan baru, total ${out.totalStored ?? 0} tersimpan).`);
        } else if (step.name === 'get_channel_tasks') {
            lines.push(`• Ditemukan ${out.matchedCount ?? 0} pesan di arsip saluran.`);
        } else if (step.name === 'edit_file' || step.name === 'write_file') {
            lines.push(`• File: ${out.path || step.arguments?.path} (${out.replacements ? `${out.replacements} penggantian` : `${out.bytes || 0} byte`})`);
        } else if (step.name === 'manage_path') {
            lines.push(`• Aksi ${out.action || step.arguments?.action}: ${out.path || step.arguments?.path}`);
        } else if (step.name === 'pm2_action') {
            lines.push(`• ${out.message || (out.output ? truncateText(out.output, 1200) : 'Selesai dijalankan.')}`);
        } else if (step.name === 'get_server_status') {
            lines.push(`• RAM: ${out.ram?.used}/${out.ram?.total} (${out.ram?.usedPercent}) | Disk: ${out.disk?.used || '-'}/${out.disk?.total || '-'} | CPU: ${out.cpuUsage || '-'}`);
        } else if (step.name === 'bot_db_query') {
            lines.push('```' + truncateText(JSON.stringify(out, null, 2), 1200) + '```');
        } else if (out.stdout && out.stdout !== '(kosong)') {
            lines.push('```' + truncateText(out.stdout, 1200) + '```');
        } else if (out.stderr) {
            lines.push('```' + truncateText(out.stderr, 800) + '```');
        } else if (out.message) {
            lines.push(`• ${out.message}`);
        } else {
            lines.push('• Selesai dijalankan.');
        }
    }
    if (errorMsg) {
        lines.push(`\n_(Catatan: AI gagal merangkum otomatis: ${errorMsg})_`);
    }
    return lines.join('\n').trim();
}

function summarizeExecutedStepsForHistory(executedSteps) {
    if (!executedSteps || executedSteps.length === 0) return '';
    const items = executedSteps.map((s) => {
        const ok = !(s.output?.error || s.output?.success === false);
        const argHint = s.arguments?.command || s.arguments?.path || s.arguments?.paths?.join(',') || s.arguments?.target || s.arguments?.action || s.arguments?.query || '';
        const clippedHint = String(argHint).slice(0, 60);
        return `${s.name}(${clippedHint}):${ok ? 'ok' : 'err'}`;
    });
    return `[Aksi dijalankan: ${items.join('; ')}]`;
}

function resolveSafePath(targetPath = '.') {
    if (!targetPath || targetPath === '.') return process.cwd();
    return path.isAbsolute(targetPath) ? path.normalize(targetPath) : path.resolve(process.cwd(), targetPath);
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

    async get_channel_tasks({ query = '', limit = 20, onlyWithMedia = false, sinceDays = 0 }) {
        return queryChannelMessages({ query, limit, onlyWithMedia, sinceDays });
    },

    async send_channel_media({ messageIds = [], query = '', limit = 5, asDocument = false }, ctx) {
        return await sendChannelMedia(ctx?.sock, ctx?.remoteJid, ctx?.m, {
            messageIds,
            query,
            limit,
            asDocument
        });
    },

    async sync_channel_tasks(_args, ctx) {
        return await syncChannelHistory(ctx?.sock, null, { force: false });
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

        if (ALWAYS_FORBIDDEN_BOT_COMMANDS.has(cmdName)) {
            return { error: `Command ".${cmdName}" tidak diizinkan untuk dieksekusi otomatis oleh AI.` };
        }

        if (OWNER_ONLY_BOT_COMMANDS.has(cmdName) && !ctx.isOwner) {
            return { error: `Command ".${cmdName}" hanya dapat dijalankan oleh Owner Bot.` };
        }

        const targetPlugin = plugins.find((p) => p.command && p.command.includes(cmdName));
        if (!targetPlugin) {
            return { error: `Command ".${cmdName}" tidak ditemukan di daftar plugin bot.` };
        }

        try {
            const capturedReplies = [];
            const clonedMsgData = {
                ...ctx.msgData,
                commandName: cmdName,
                args,
                messageContent: `.${cmdName}${args.length ? ' ' + args.join(' ') : ''}`,
                reply: async (text) => {
                    if (typeof text === 'string') capturedReplies.push(text.slice(0, 300));
                    return ctx.msgData.reply(text);
                }
            };

            const { user, group, setting } = await processAuth(ctx.sock, clonedMsgData);
            const isValid = await validatePlugin(ctx.sock, ctx.m, clonedMsgData, user, group, targetPlugin, setting);
            if (!isValid) {
                if (targetPlugin.isOwner && !user?.isOwner) {
                    return { success: false, message: `Gagal: Command .${cmdName} hanya untuk Owner Bot.` };
                }
                if (targetPlugin.isAdmin && !clonedMsgData.isAdmin && !user?.isOwner) {
                    return { success: false, message: `Gagal: Pengirim bukan Admin grup untuk menjalankan .${cmdName}.` };
                }
                if (targetPlugin.isBotAdmin && !clonedMsgData.isBotAdmin) {
                    return { success: false, message: `Gagal: Bot belum berstatus Admin grup untuk menjalankan .${cmdName}.` };
                }
                return { success: false, message: `Pengguna tidak memenuhi syarat izin/limit untuk menjalankan .${cmdName}.` };
            }

            await targetPlugin.execute(ctx.sock, ctx.m, clonedMsgData, user, group, plugins);
            return {
                success: true,
                executed: `.${cmdName}`,
                args,
                pluginReplies: capturedReplies.length > 0 ? capturedReplies : undefined
            };
        } catch (err) {
            return { error: `Gagal menjalankan .${cmdName}: ${err.message}` };
        }
    }
};

/**
 * Tool server & manajemen bot penuh (khusus Owner Bot)
 */
const OWNER_SERVER_TOOLS = {
    async run_command({ command, cwd, timeoutMs = 45000 }) {
        if (!command || typeof command !== 'string') {
            return { error: 'Parameter command wajib diisi.' };
        }

        for (const pattern of BLOCKED_COMMAND_PATTERNS) {
            if (pattern.test(command)) {
                return { error: 'Perintah diblokir oleh sistem keamanan karena berpotensi merusak atau mematikan server secara permanen.' };
            }
        }

        const workDir = cwd ? resolveSafePath(cwd) : process.cwd();
        const timeout = Math.min(Math.max(Number(timeoutMs) || 45000, 1000), 120000);

        try {
            const { stdout, stderr } = await execAsync(command, {
                cwd: workDir,
                timeout,
                maxBuffer: 1024 * 1024 * 4,
                env: {
                    ...process.env,
                    NO_COLOR: '1',
                    FORCE_COLOR: '0',
                    CI: '1',
                    PAGER: 'cat',
                    TERM: 'dumb',
                    GIT_TERMINAL_PROMPT: '0'
                }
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
                timedOut: Boolean(err.killed),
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

        const [cpuUsage, disk, pm2List] = await Promise.all([
            sampleCpuUsagePercent(150),
            getDiskStats(process.cwd()),
            getPm2ListSafe(4000)
        ]);

        return {
            hostname: os.hostname(),
            platform: `${os.platform()} (${os.release()}) ${os.arch()}`,
            cwd: process.cwd(),
            nodeVersion: process.version,
            botPid: process.pid,
            cpuModel: cpus?.[0]?.model || 'Unknown',
            cpuCores: cpus?.length || 0,
            cpuUsage,
            loadAvg: os.loadavg().map((v) => Number(v.toFixed(2))),
            ram: {
                total: formatBytes(totalMem),
                used: formatBytes(usedMem),
                free: formatBytes(freeMem),
                usedPercent: `${((usedMem / totalMem) * 100).toFixed(1)}%`
            },
            disk,
            botProcessMemory: {
                rss: formatBytes(procMem.rss),
                heapUsed: formatBytes(procMem.heapUsed),
                heapTotal: formatBytes(procMem.heapTotal)
            },
            systemUptime: formatUptime(os.uptime()),
            botUptime: formatUptime(process.uptime()),
            pm2: pm2List || 'PM2 tidak tersedia atau tidak aktif'
        };
    },

    async pm2_action({ action = 'list', target = '', lines = 40 }) {
        const act = String(action || 'list').toLowerCase().trim();
        const allowed = new Set(['list', 'status', 'logs', 'restart', 'reload', 'stop', 'start', 'describe']);
        if (!allowed.has(act)) {
            return { error: `Aksi PM2 "${act}" tidak didukung. Gunakan: list, logs, restart, reload, stop, start, describe.` };
        }

        const safeEnv = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };

        if (act === 'list' || act === 'status') {
            const list = await getPm2ListSafe(8000);
            if (!list) return { error: 'PM2 tidak tersedia atau gagal membaca daftar proses.' };
            return { success: true, count: list.length, processes: list };
        }

        const cleanTarget = String(target || '').trim();
        if (!cleanTarget && act !== 'logs') {
            return { error: `Parameter target (nama atau pm_id proses PM2) wajib diisi untuk aksi "${act}".` };
        }

        if (act === 'logs') {
            const lineCount = Math.min(Math.max(Number(lines) || 40, 5), 200);
            const args = ['logs', ...(cleanTarget ? [cleanTarget] : []), '--nostream', '--lines', String(lineCount)];
            try {
                const { stdout, stderr } = await execFileAsync('pm2', args, { timeout: 15000, maxBuffer: 1024 * 1024 * 2, env: safeEnv });
                return {
                    success: true,
                    action: act,
                    target: cleanTarget || 'all',
                    output: truncateText(`${stdout || ''}\n${stderr || ''}`.trim())
                };
            } catch (err) {
                return { error: `Gagal membaca log PM2: ${truncateText(err.stderr || err.message, 1500)}` };
            }
        }

        if (act === 'describe') {
            try {
                const { stdout } = await execFileAsync('pm2', ['describe', cleanTarget], { timeout: 10000, maxBuffer: 1024 * 1024 * 2, env: safeEnv });
                return { success: true, target: cleanTarget, output: truncateText(stdout?.trim() || '(kosong)') };
            } catch (err) {
                return { error: `Gagal describe proses "${cleanTarget}": ${truncateText(err.stderr || err.message, 1000)}` };
            }
        }

        // Deteksi apakah target restart/reload/stop adalah proses bot ini sendiri
        if (['restart', 'reload', 'stop'].includes(act)) {
            const list = await getPm2ListSafe(4000);
            const isSelf =
                cleanTarget.toLowerCase() === 'all' ||
                (process.env.pm_id !== undefined && cleanTarget === String(process.env.pm_id)) ||
                (process.env.name && cleanTarget.toLowerCase() === String(process.env.name).toLowerCase()) ||
                Boolean(list?.some((p) => p.isCurrentBot && (String(p.pm_id) === cleanTarget || String(p.name).toLowerCase() === cleanTarget.toLowerCase())));

            if (isSelf) {
                scheduleSelfPm2Action(act, cleanTarget);
                return {
                    success: true,
                    selfRestartScheduled: true,
                    action: act,
                    target: cleanTarget,
                    message: `Perintah "pm2 ${act} ${cleanTarget}" mengenai proses bot ini sendiri. Aksi dijadwalkan berjalan 2,5 detik lagi agar balasan konfirmasi terkirim lebih dulu ke WhatsApp.`
                };
            }
        }

        try {
            const { stdout, stderr } = await execFileAsync('pm2', [act, cleanTarget], { timeout: 25000, maxBuffer: 1024 * 1024 * 2, env: safeEnv });
            return {
                success: true,
                action: act,
                target: cleanTarget,
                output: truncateText(`${stdout || ''}\n${stderr || ''}`.trim() || 'Selesai dijalankan.')
            };
        } catch (err) {
            return { error: `Gagal menjalankan pm2 ${act} ${cleanTarget}: ${truncateText(err.stderr || err.message, 1500)}` };
        }
    },

    async read_file({ path: filePath, startLine = 1, endLine = 300 }) {
        if (!filePath) return { error: 'Parameter path wajib diisi.' };
        const fullPath = resolveSafePath(filePath);
        try {
            const raw = await fs.readFile(fullPath, 'utf-8');
            const lines = raw.split(/\r?\n/);
            const start = Math.max(1, Number(startLine) || 1);
            const maxSpan = 300;
            const requestedEnd = Number(endLine) || start + maxSpan - 1;
            const end = Math.min(lines.length, Math.min(requestedEnd, start + maxSpan - 1));
            const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n');

            return {
                path: fullPath,
                totalLines: lines.length,
                showing: `${start}-${end}`,
                hasMore: end < lines.length,
                content: truncateText(slice)
            };
        } catch (err) {
            return { error: `Gagal membaca file ${fullPath}: ${err.message}` };
        }
    },

    async edit_file({ path: filePath, target, replacement = '', replaceAll = false }) {
        if (!filePath || target === undefined || target === '') {
            return { error: 'Parameter path dan target wajib diisi.' };
        }
        const fullPath = resolveSafePath(filePath);
        try {
            const original = await fs.readFile(fullPath, 'utf-8');
            const targetStr = String(target);
            const replacementStr = String(replacement);

            // Deteksi line ending agar edit tetap konsisten di Windows (CRLF) maupun Linux (LF)
            let effectiveTarget = targetStr;
            let effectiveReplacement = replacementStr;
            if (!original.includes(effectiveTarget) && original.includes('\r\n')) {
                const crlfTarget = targetStr.replace(/\r?\n/g, '\r\n');
                if (original.includes(crlfTarget)) {
                    effectiveTarget = crlfTarget;
                    effectiveReplacement = replacementStr.replace(/\r?\n/g, '\r\n');
                }
            }

            const parts = original.split(effectiveTarget);
            const occurrences = parts.length - 1;

            if (occurrences === 0) {
                return { error: `Teks target tidak ditemukan di ${fullPath}. Pastikan whitespace & baris cocok persis (cek dulu dengan read_file).` };
            }
            if (occurrences > 1 && !replaceAll) {
                return { error: `Teks target muncul ${occurrences} kali di ${fullPath}. Tambahkan baris konteks sekitar agar unik, atau set replaceAll: true.` };
            }

            const updated = replaceAll
                ? parts.join(effectiveReplacement)
                : original.replace(effectiveTarget, () => effectiveReplacement);

            await fs.writeFile(fullPath, updated, 'utf-8');
            return {
                success: true,
                path: fullPath,
                replacements: replaceAll ? occurrences : 1,
                beforeBytes: Buffer.byteLength(original, 'utf-8'),
                afterBytes: Buffer.byteLength(updated, 'utf-8')
            };
        } catch (err) {
            return { error: `Gagal mengedit file ${fullPath}: ${err.message}` };
        }
    },

    async write_file({ path: filePath, content, append = false }) {
        if (!filePath || content === undefined) {
            return { error: 'Parameter path dan content wajib diisi.' };
        }
        const fullPath = resolveSafePath(filePath);
        try {
            await fs.mkdir(path.dirname(fullPath), { recursive: true });
            const text = String(content);
            if (append) {
                await fs.appendFile(fullPath, text, 'utf-8');
            } else {
                await fs.writeFile(fullPath, text, 'utf-8');
            }
            return {
                success: true,
                path: fullPath,
                mode: append ? 'append' : 'overwrite',
                bytes: Buffer.byteLength(text, 'utf-8')
            };
        } catch (err) {
            return { error: `Gagal menulis file ${fullPath}: ${err.message}` };
        }
    },

    async manage_path({ action, path: targetPath, destination }) {
        if (!action || !targetPath) {
            return { error: 'Parameter action dan path wajib diisi.' };
        }
        const act = String(action).toLowerCase().trim();
        const fullPath = resolveSafePath(targetPath);

        try {
            if (act === 'stat') {
                const stat = await fs.stat(fullPath);
                return {
                    success: true,
                    action: act,
                    path: fullPath,
                    type: stat.isDirectory() ? 'dir' : 'file',
                    size: formatBytes(stat.size),
                    sizeBytes: stat.size,
                    modified: stat.mtime.toISOString()
                };
            }

            if (act === 'mkdir') {
                await fs.mkdir(fullPath, { recursive: true });
                return { success: true, action: act, path: fullPath };
            }

            if (act === 'move' || act === 'rename') {
                if (!destination) return { error: 'Parameter destination wajib diisi untuk move/rename.' };
                const destPath = resolveSafePath(destination);
                await fs.mkdir(path.dirname(destPath), { recursive: true });
                await fs.rename(fullPath, destPath);
                return { success: true, action: act, from: fullPath, to: destPath };
            }

            if (act === 'copy') {
                if (!destination) return { error: 'Parameter destination wajib diisi untuk copy.' };
                const destPath = resolveSafePath(destination);
                await fs.mkdir(path.dirname(destPath), { recursive: true });
                await fs.cp(fullPath, destPath, { recursive: true });
                return { success: true, action: act, from: fullPath, to: destPath };
            }

            if (act === 'delete') {
                const isRoot = path.dirname(fullPath) === fullPath;
                const isCwd = fullPath === process.cwd();
                const baseName = path.basename(fullPath);
                if (isRoot || isCwd || PROTECTED_DELETE_NAMES.has(baseName)) {
                    return { error: `Penghapusan "${fullPath}" diblokir oleh proteksi file/direktori kritis.` };
                }
                await fs.rm(fullPath, { recursive: true, force: false });
                return { success: true, action: act, path: fullPath };
            }

            return { error: `Aksi manage_path "${act}" tidak dikenal. Gunakan: stat, mkdir, move, copy, delete.` };
        } catch (err) {
            return { error: `Gagal menjalankan ${act} pada ${fullPath}: ${err.message}` };
        }
    },

    async list_dir({ path: dirPath = '.', showHidden = true, sortBy = 'name' }) {
        const fullPath = resolveSafePath(dirPath);
        try {
            const entries = await fs.readdir(fullPath, { withFileTypes: true });
            const filtered = showHidden ? entries : entries.filter((e) => !e.name.startsWith('.'));

            const detailed = await Promise.all(
                filtered.slice(0, 150).map(async (e) => {
                    const entryPath = path.join(fullPath, e.name);
                    try {
                        const stat = await fs.stat(entryPath);
                        return {
                            name: e.name,
                            type: e.isDirectory() ? 'dir' : 'file',
                            sizeBytes: e.isDirectory() ? 0 : stat.size,
                            size: e.isDirectory() ? '-' : formatBytes(stat.size),
                            modified: stat.mtime.toISOString()
                        };
                    } catch {
                        return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', sizeBytes: 0, size: '-', modified: '' };
                    }
                })
            );

            if (sortBy === 'newest') {
                detailed.sort((a, b) => (b.modified || '').localeCompare(a.modified || ''));
            } else if (sortBy === 'size') {
                detailed.sort((a, b) => b.sizeBytes - a.sizeBytes);
            } else {
                detailed.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
            }

            return {
                path: fullPath,
                totalItems: filtered.length,
                items: detailed.map(({ sizeBytes, ...rest }) => rest)
            };
        } catch (err) {
            return { error: `Gagal membaca direktori ${fullPath}: ${err.message}` };
        }
    },

    async search_files({ query, dir = '.', isRegex = false, globExt = '', caseSensitive = false }) {
        if (!query) return { error: 'Parameter query wajib diisi.' };
        const baseDir = resolveSafePath(dir);
        const results = [];
        const ignoreDirs = new Set(['node_modules', '.git', 'session', 'sessions', 'sessions_ai', 'dist']);

        let matcher = null;
        if (isRegex) {
            try {
                matcher = new RegExp(query, caseSensitive ? '' : 'i');
            } catch (err) {
                return { error: `Regex tidak valid: ${err.message}` };
            }
        }
        const queryLower = String(query).toLowerCase();
        const allowedExts = globExt
            ? new Set(String(globExt).split(',').map((e) => e.trim().toLowerCase().replace(/^\./, '')).filter(Boolean))
            : null;

        async function walk(currentDir, depth = 0) {
            if (depth > 5 || results.length >= 50) return;
            let entries;
            try {
                entries = await fs.readdir(currentDir, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                if (results.length >= 50) break;
                if (entry.isDirectory()) {
                    if (!ignoreDirs.has(entry.name)) {
                        await walk(path.join(currentDir, entry.name), depth + 1);
                    }
                } else {
                    const ext = path.extname(entry.name).toLowerCase().replace(/^\./, '');
                    const defaultCodeFile = /\.(js|mjs|cjs|ts|json|md|env|yml|yaml|txt|sql|py|sh|bat|css|html)$/i.test(entry.name);
                    if (allowedExts ? !allowedExts.has(ext) : !defaultCodeFile) continue;

                    const filePath = path.join(currentDir, entry.name);
                    try {
                        const stat = await fs.stat(filePath);
                        if (stat.size > 1024 * 1024) continue;
                        const content = await fs.readFile(filePath, 'utf-8');
                        const lines = content.split(/\r?\n/);
                        for (let i = 0; i < lines.length; i++) {
                            const hit = matcher
                                ? matcher.test(lines[i])
                                : (caseSensitive ? lines[i].includes(query) : lines[i].toLowerCase().includes(queryLower));
                            if (hit) {
                                results.push({
                                    file: path.relative(process.cwd(), filePath),
                                    line: i + 1,
                                    preview: lines[i].trim().slice(0, 160)
                                });
                                if (results.length >= 50) break;
                            }
                        }
                    } catch { }
                }
            }
        }

        await walk(baseDir);
        return { query, baseDir, totalMatches: results.length, matches: results };
    },

    async send_file_to_chat({ path: filePath, paths, dir, caption = '', asDocument = false }, ctx) {
        if (!ctx?.sock || !ctx?.remoteJid) return { error: 'Konteks WhatsApp tidak tersedia.' };

        let targetPaths = [];
        if (Array.isArray(paths) && paths.length > 0) {
            targetPaths = [...paths];
        } else if (dir) {
            const fullDir = resolveSafePath(dir);
            try {
                const entries = await fs.readdir(fullDir, { withFileTypes: true });
                targetPaths = entries.filter((e) => e.isFile()).map((e) => path.join(fullDir, e.name));
            } catch (err) {
                return { error: `Gagal membaca folder ${fullDir}: ${err.message}` };
            }
        } else if (filePath) {
            targetPaths = [filePath];
        }

        if (targetPaths.length === 0) {
            return { error: 'Tidak ada file yang ditemukan untuk dikirim (isi path, paths, atau dir).' };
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
                } else if (!asDocument && ['.mp3', '.ogg', '.m4a', '.wav'].includes(ext)) {
                    await ctx.sock.sendMessage(ctx.remoteJid, {
                        audio: buffer,
                        mimetype: ext === '.mp3' ? 'audio/mpeg' : mimetype,
                        ptt: false,
                        fileName
                    }, { quoted: ctx.m });
                } else if (!asDocument && ext === '.webp') {
                    await ctx.sock.sendMessage(ctx.remoteJid, {
                        sticker: buffer
                    }, { quoted: ctx.m });
                } else {
                    await ctx.sock.sendMessage(ctx.remoteJid, {
                        document: buffer,
                        fileName,
                        mimetype,
                        caption: fileCaption
                    }, { quoted: ctx.m });
                }

                sentFiles.push({ file: fileName, size: formatBytes(stat.size) });
            } catch (err) {
                errors.push(`${target}: ${err.message}`);
            }
        }

        return {
            success: sentFiles.length > 0,
            sentCount: sentFiles.length,
            remainingTruncated: targetPaths.length > 10 ? targetPaths.length - 10 : undefined,
            sentFiles,
            errors: errors.length > 0 ? errors : undefined
        };
    },

    async bot_db_query({ action = 'stats', target = '', limit = 20, data = {} }) {
        const act = String(action || 'stats').toLowerCase().trim();
        const maxRows = Math.min(Math.max(Number(limit) || 20, 1), 100);

        try {
            if (act === 'stats') {
                const [totalUsers, registeredUsers, premiumUsers, bannedUsers, totalGroups, autoAiGroups, bannedGroups, setting] = await Promise.all([
                    User.count(),
                    User.count({ where: { is_registered: true } }),
                    User.count({ where: { is_premium: true } }),
                    User.count({ where: { is_banned: true } }),
                    Group.count(),
                    Group.count({ where: { is_autoai: true } }),
                    Group.count({ where: { is_ban: true } }),
                    Setting.findByPk(1)
                ]);
                return {
                    success: true,
                    users: { total: totalUsers, registered: registeredUsers, premium: premiumUsers, banned: bannedUsers },
                    groups: { total: totalGroups, autoAiActive: autoAiGroups, banned: bannedGroups },
                    settings: setting ? {
                        is_public: setting.is_public,
                        is_register: setting.is_register,
                        is_gconly: setting.is_gconly,
                        fonnte_configured: Boolean(setting.fonnte_token)
                    } : null
                };
            }

            if (act === 'list_groups') {
                const where = target ? { name: { [Op.like]: `%${target}%` } } : undefined;
                const rows = await Group.findAll({ where, limit: maxRows, order: [['updatedAt', 'DESC']] });
                return {
                    success: true,
                    count: rows.length,
                    groups: rows.map((g) => ({
                        jid: g.jid,
                        name: g.name,
                        is_autoai: g.is_autoai,
                        is_welcome: g.is_welcome,
                        is_limited: g.is_limited,
                        is_ban: g.is_ban
                    }))
                };
            }

            if (act === 'list_users' || act === 'find_user') {
                const where = target
                    ? { [Op.or]: [{ jid: { [Op.like]: `%${target}%` } }, { name: { [Op.like]: `%${target}%` } }] }
                    : undefined;
                const rows = await User.findAll({ where, limit: maxRows, order: [['updatedAt', 'DESC']] });
                return {
                    success: true,
                    count: rows.length,
                    users: rows.map((u) => ({
                        jid: u.jid,
                        name: u.name,
                        is_registered: u.is_registered,
                        is_premium: u.is_premium,
                        is_banned: u.is_banned,
                        limit: u.limit
                    }))
                };
            }

            if (act === 'update_user') {
                if (!target) return { error: 'Parameter target (jid user) wajib diisi.' };
                const user = await User.findByPk(target);
                if (!user) return { error: `User "${target}" tidak ditemukan.` };
                const allowedFields = {};
                for (const k of ['is_premium', 'is_banned', 'is_registered', 'limit', 'name']) {
                    if (data && data[k] !== undefined) allowedFields[k] = data[k];
                }
                if (Object.keys(allowedFields).length === 0) return { error: 'Tidak ada field valid di data (is_premium, is_banned, is_registered, limit, name).' };
                await user.update(allowedFields);
                return { success: true, updated: user.jid, fields: allowedFields };
            }

            if (act === 'update_group') {
                if (!target) return { error: 'Parameter target (jid grup) wajib diisi.' };
                const group = await Group.findByPk(target);
                if (!group) return { error: `Grup "${target}" tidak ditemukan.` };
                const allowedFields = {};
                for (const k of ['is_welcome', 'is_ban', 'is_limited', 'is_autoai', 'name']) {
                    if (data && data[k] !== undefined) allowedFields[k] = data[k];
                }
                if (Object.keys(allowedFields).length === 0) return { error: 'Tidak ada field valid di data (is_welcome, is_ban, is_limited, is_autoai, name).' };
                await group.update(allowedFields);
                return { success: true, updated: group.jid, fields: allowedFields };
            }

            if (act === 'get_settings') {
                const s = await Setting.findByPk(1);
                if (!s) return { error: 'Setting default belum tersedia.' };
                return {
                    success: true,
                    settings: {
                        is_public: s.is_public,
                        is_register: s.is_register,
                        is_gconly: s.is_gconly,
                        fonnte_configured: Boolean(s.fonnte_token)
                    }
                };
            }

            if (act === 'update_settings') {
                const [s] = await Setting.findOrCreate({ where: { id: 1 } });
                const allowedFields = {};
                for (const k of ['is_public', 'is_register', 'is_gconly']) {
                    if (data && typeof data[k] === 'boolean') allowedFields[k] = data[k];
                }
                if (Object.keys(allowedFields).length === 0) return { error: 'Tidak ada field boolean valid di data (is_public, is_register, is_gconly).' };
                await s.update(allowedFields);
                return { success: true, updated: allowedFields };
            }

            return { error: `Aksi bot_db_query "${act}" tidak dikenal. Gunakan: stats, list_groups, list_users, find_user, update_user, update_group, get_settings, update_settings.` };
        } catch (err) {
            return { error: `Error database: ${err.message}` };
        }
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
        if (!primary || ALWAYS_FORBIDDEN_BOT_COMMANDS.has(primary)) continue;
        if (OWNER_ONLY_BOT_COMMANDS.has(primary) && !isOwner) continue;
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
    const chInfo = getTrackedChannelInfo();
    const channelHint = chInfo.configured
        ? `\nSALURAN TUGAS WA YANG DIPANTAU: "${chInfo.name}" (${chInfo.totalMessages} pesan terarsip).
Jika pengguna (SIAPA SAJA) bertanya tentang tugas, PR, pengumuman, deadline, info dari saluran, atau meminta dikirimkan gambar/file tugas dari saluran:
- WAJIB panggil get_channel_tasks terlebih dahulu (jangan mengarang!). Jika pengguna merasa ada tugas terbaru yang belum muncul, panggil sync_channel_tasks dulu lalu get_channel_tasks.
- Jika pengguna meminta gambar/foto/dokumen tugas dari saluran, panggil send_channel_media dengan messageIds (dari hasil get_channel_tasks) atau query yang sesuai.`
        : '';

    const publicSection = `
KEMAMPUAN TOOL PINTAR (WEB, SALURAN TUGAS & BOT COMMAND):
Kamu punya akses ke tool nyata berikut jika dibutuhkan:
1. web_search({"query": "...", "maxResults": 5}) -> Cari informasi terbaru di internet (berita, cuaca, kurs, fakta terkini, dll).
2. fetch_webpage({"url": "https://..."}) -> Buka dan baca isi teks dari sebuah link/URL halaman web.
3. get_channel_tasks({"query": "", "limit": 20, "onlyWithMedia": false, "sinceDays": 0}) -> Baca/cari pesan tugas & pengumuman dari arsip Saluran WhatsApp tugas (read-only, aman untuk semua pengguna).
4. send_channel_media({"messageIds": ["id1", "id2"], "query": "", "limit": 5, "asDocument": false}) -> Kirim gambar/dokumen/video tugas dari arsip Saluran WhatsApp langsung ke chat ini (aman untuk semua pengguna).
5. sync_channel_tasks({}) -> Tarik pesan terbaru dari Saluran WhatsApp tugas sekarang (ada cooldown 15 detik).
6. run_bot_command({"command": ".namacommand argumen"}) -> Jalankan fitur plugin bot WhatsApp di bawah ini secara langsung sesuai permintaan pengguna:
${commandCatalog}${channelHint}`;

    const ownerSection = isOwner ? `

MODE AI AGENT SERVER (AKTIF — KHUSUS OWNER):
Sebagai Owner Utama, kamu memiliki akses penuh ke server tempat bot berjalan (OS: ${os.platform()}, CWD: ${process.cwd()}, PID: ${process.pid}). JANGAN pernah mengarang hasil — selalu gunakan tool nyata di bawah ini:
4. get_server_status({}) -> Snapshot lengkap server (OS, CPU %, loadAvg, RAM, Disk, uptime, memori bot, dan daftar PM2).
5. pm2_action({"action": "list|logs|restart|reload|stop|start|describe", "target": "...", "lines": 40}) -> Kelola proses PM2 dengan aman (otomatis non-streaming untuk logs & otomatis menjadwalkan delay jika me-restart proses bot ini sendiri!).
6. run_command({"command": "...", "cwd": "...", "timeoutMs": 45000}) -> Jalankan perintah shell/terminal di server (timeout maks 120s). JANGAN jalankan perintah blocking/interaktif seperti "tail -f" atau "watch" (selalu pakai "tail -n 50").
7. read_file({"path": "...", "startLine": 1, "endLine": 300}) -> Baca isi file di server (maks 300 baris per panggilan, bisa lanjut pakai startLine).
8. edit_file({"path": "...", "target": "...", "replacement": "...", "replaceAll": false}) -> Edit sebagian baris kode secara presisi tanpa menimpa seluruh file! (Sangat disarankan untuk memperbaiki bug di file besar, lalu cek dengan "node -c <file>").
9. write_file({"path": "...", "content": "...", "append": false}) -> Buat file baru, timpa file kecil, atau tambahkan baris (append: true).
10. manage_path({"action": "stat|mkdir|move|copy|delete", "path": "...", "destination": "..."}) -> Kelola file/folder (info ukuran, buat folder, pindah/rename, salin, hapus).
11. list_dir({"path": ".", "showHidden": true, "sortBy": "name|newest|size"}) -> Lihat isi folder lengkap dengan ukuran dan waktu modifikasi.
12. search_files({"query": "...", "dir": ".", "isRegex": false, "globExt": "", "caseSensitive": false}) -> Cari teks/regex di file project.
13. send_file_to_chat({"paths": ["file1", "file2"], "dir": "", "caption": "", "asDocument": false}) -> Kirim 1 file ("path"), banyak file ("paths"), atau seluruh isi folder ("dir") langsung ke WhatsApp (maks 10 file/panggilan; foto/video/audio/stiker otomatis dikirim sesuai format).
14. bot_db_query({"action": "stats|list_groups|list_users|find_user|update_user|update_group|get_settings|update_settings", "target": "", "limit": 20, "data": {}}) -> Cek statistik bot, cari/update user/grup/limit/setting langsung di database.` : `

BATASAN KEAMANAN SERVER (PENGGUNA NON-OWNER):
- Pengguna saat ini BUKAN Owner Bot. Kamu TIDAK memiliki akses ke server, terminal, PM2, database, folder/file sistem (seperti tmp, .env, logs, config), maupun mengirim file dari server untuk pengguna ini.
- Untuk obrolan biasa atau menanggapi topik diskusi sebelumnya, layani seperti biasa dengan ramah.
- NAMUN, jika pengguna ini meminta mengeksekusi sesuatu di server, mengecek/merestart server, melihat isi folder/file server, atau meminta dikirimkan file/foto dari folder server (meskipun sebelumnya ada di riwayat thread Owner), DILARANG KERAS mengiyakan atau berpura-pura mengirim! TOLAK dengan tegas & sopan bahwa akses serta eksekusi server hanya khusus untuk Owner.`;

    return `${publicSection}${ownerSection}

ATURAN PEMANGGILAN TOOL:
- Hanya panggil tool jika pertanyaan memang membutuhkan data internet real-time, membuka URL, membaca/mengirim tugas saluran, menjalankan fitur bot, atau aksi server/DB (jika hanya ngobrol biasa atau pertanyaan pengetahuan umum, jawab langsung tanpa tool).
- Saat memanggil tool, balas HANYA dengan blok XML berikut (boleh menyertakan lebih dari satu blok <tool_call> jika ada beberapa aksi sekaligus):
<tool_call>
{"name": "nama_tool", "arguments": {"param": "nilai"}}
</tool_call>
- DILARANG KERAS menulis <tool_result>, [Aksi dijalankan: ...], atau mengarang/memalsukan isi tugas, tanggal, nama mata kuliah, maupun ID saluran! Sistem yang akan mengeksekusi tool dan mengirimkan <tool_result> asli kepadamu.
- Untuk tugas edit kode: baca file dulu dengan read_file -> gunakan edit_file (jangan timpa file panjang dengan write_file) -> verifikasi sintaks dengan run_command ("node -c <file>").
- Jika pengguna meminta mengirim lebih dari 1 file (atau semua file di suatu folder), pastikan SEMUA terkirim memakai "paths": [...] atau "dir": "...".
- Jika mengulang perintah/aksi yang gagal, ubah pendekatannya (jangan memanggil perintah yang persis sama berulang kali).
- Maksimal ${MAX_AGENT_STEPS} langkah per giliran. Setelah selesai, berikan jawaban akhir yang rapi, jelas, dan jujur sesuai hasil tool dengan gaya Nexure-Bot (tanpa menampilkan tag XML atau log teknis internal)!`.trim();
}

/**
 * Mengekstrak satu atau lebih pemanggilan tool dari respon teks AI secara tahan banting
 * @returns {{ calls: Array<{ name: string, arguments: object }>, parseErrors: string[] }}
 */
function parseToolCalls(responseText) {
    const calls = [];
    const parseErrors = [];
    if (!responseText || typeof responseText !== 'string') {
        return { calls, parseErrors };
    }

    const matches = [...responseText.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)];

    // Deteksi tag <tool_call> yang tidak tertutup (biasanya karena terpotong batas token)
    const openCount = (responseText.match(/<tool_call>/gi) || []).length;
    const closeCount = (responseText.match(/<\/tool_call>/gi) || []).length;
    if (openCount > closeCount) {
        parseErrors.push('Ada tag <tool_call> yang tidak tertutup </tool_call>. Pastikan JSON singkat dan lengkap.');
    }

    for (const match of matches) {
        let jsonStr = match[1].trim();
        jsonStr = jsonStr.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        // Perbaikan ringan trailing comma sebelum } atau ]
        const cleanedJson = jsonStr.replace(/,\s*([}\]])/g, '$1');

        try {
            const parsed = JSON.parse(cleanedJson);
            if (parsed && typeof parsed.name === 'string') {
                calls.push({
                    name: parsed.name.trim(),
                    arguments: parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {}
                });
            } else {
                parseErrors.push(`Objek tool_call harus memiliki field string "name": ${jsonStr.slice(0, 120)}`);
            }
        } catch (err) {
            console.warn('[AIAgent] Gagal parse JSON tool_call:', err.message);
            parseErrors.push(`JSON tool_call tidak valid (${err.message}). Cuplikan: ${jsonStr.slice(0, 160)}`);
        }
    }

    return { calls, parseErrors };
}

/**
 * Memanggil DeeperSeeker dengan fallback otomatis ke Gemini jika DeeperSeeker gagal/sibuk,
 * sehingga loop tool-calling tetap berjalan mulus di provider mana pun.
 */
async function callWithFallback({ messages, systemPrompt, think = false, inlineMedia = null }) {
    if (inlineMedia && config.GEMINI_API_KEY) {
        try {
            const geminiContents = messages.map((msg, idx) => {
                const role = msg.role === 'assistant' ? 'model' : 'user';
                const parts = Array.isArray(msg.content)
                    ? msg.content.map((c) => ({ text: c.type === 'text' ? (c.text || '') : '' })).filter((p) => p.text)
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
                maxTokens: MAX_LLM_OUTPUT_TOKENS
            });
        } catch (gemErr) {
            console.warn('[AIAgent] Gemini audio/video gagal, lanjut ke DeeperSeeker:', gemErr.message);
        }
    }

    try {
        return await callDeeperSeeker({
            messages,
            systemPrompt,
            think,
            maxTokens: MAX_LLM_OUTPUT_TOKENS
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
            maxTokens: MAX_LLM_OUTPUT_TOKENS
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
    remoteJid,
    onActions = null
}) {
    const messages = [];

    for (const item of history) {
        const role = item.role === 'model' ? 'assistant' : 'user';
        const rawContent = Array.isArray(item.parts)
            ? item.parts.map((p) => p.text || '').join('\n').trim()
            : (item.content || '');
        // Bersihkan artefak lama dari histori tersimpan agar model tidak meniru [Aksi dijalankan: ...] atau <tool_result>
        const content = role === 'assistant' ? stripToolCallArtifacts(rawContent) : rawContent;
        if (content) {
            messages.push({ role, content });
        }
    }

    // Jika pengguna bertanya soal tugas/saluran, sisipkan snapshot asli arsip saluran (anti-halusinasi)
    let enrichedPrompt = prompt;
    const chInfo = getTrackedChannelInfo();
    const isTaskChannelQuery = chInfo.configured && /\b(tugas|pr|saluran|channel|kbr|pengumuman|deadline|matkul|kuliah|praktek|praktik|laporan)\b/i.test(String(prompt || ''));
    if (isTaskChannelQuery) {
        const snapshot = queryChannelMessages({ limit: 15 });
        const snapshotNote = snapshot.totalArchived > 0
            ? `[DATA ASLI ARSIP SALURAN "${snapshot.channelName}" — ${snapshot.totalArchived} pesan tersimpan, terakhir sync: ${snapshot.lastSyncAt || '-'}]\n${JSON.stringify(snapshot.messages, null, 2)}\n(Gunakan HANYA data asli di atas saat menjawab! Jika diminta gambar/file tugas, panggil send_channel_media dengan messageIds dari daftar di atas. Jika pengguna meminta update paling baru, boleh panggil sync_channel_tasks dulu.)`
            : `[INFO ASLI ARSIP SALURAN "${snapshot.channelName}"]: Saat ini arsip lokal masih 0 pesan (kosong). WAJIB panggil <tool_call>{"name":"sync_channel_tasks","arguments":{}}</tool_call> dulu, lalu JANGAN mengarang tugas jika tetap kosong!`;
        enrichedPrompt = `${snapshotNote}\n\n${prompt}`;
    }

    if (imgUrl) {
        messages.push({
            role: 'user',
            content: [
                { type: 'text', text: enrichedPrompt },
                { type: 'image_url', image_url: { url: imgUrl } }
            ]
        });
    } else {
        messages.push({ role: 'user', content: enrichedPrompt });
    }

    const executedSteps = [];
    const callSignatures = new Map();
    let reactedStatus = '';
    let fakeOutputRetries = 0;

    const updateProgressReaction = (emoji) => {
        if (!sock || !remoteJid || !m?.key || reactedStatus === emoji) return;
        reactedStatus = emoji;
        sock.sendMessage(remoteJid, { react: { text: emoji, key: m.key } }).catch(() => { });
    };

    try {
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

            const { calls: toolCalls, parseErrors } = parseToolCalls(aiText);

            // Jika format JSON/XML tool_call rusak, minta model memperbaiki di langkah berikutnya (jangan bocor ke WA!)
            if (toolCalls.length === 0 && parseErrors.length > 0) {
                messages.push({ role: 'assistant', content: aiText });
                messages.push({
                    role: 'user',
                    content: `[PERINGATAN FORMAT TOOL_CALL]\n${parseErrors.join('\n')}\nPerbaiki format JSON di dalam <tool_call>...</tool_call> agar valid (escape newline/kutip dengan benar), atau berikan jawaban akhir tanpa tag <tool_call>.`
                });
                continue;
            }

            if (toolCalls.length === 0) {
                // Cegah AI memalsukan <tool_result> atau meniru [Aksi dijalankan: ...] tanpa benar-benar memanggil tool
                if (hasFabricatedToolOutput(aiText) && fakeOutputRetries < 2) {
                    fakeOutputRetries++;
                    console.warn(`[AIAgent] Mendeteksi output tool palsu/halusinasi (retry ${fakeOutputRetries}/2), meminta koreksi...`);
                    messages.push({ role: 'assistant', content: aiText });
                    messages.push({
                        role: 'user',
                        content: '[KOREKSI SISTEM] JANGAN pernah menulis [Aksi dijalankan: ...] atau <tool_result> sendiri! Itu palsu karena sistem tidak menjalankan tool apa pun. Jika butuh data terbaru, balas HANYA dengan <tool_call>{"name":"nama_tool","arguments":{...}}</tool_call>. Jika data asli sudah tersedia di prompt, jawab langsung dengan jujur TANPA <tool_result> dan TANPA [Aksi dijalankan: ...].'
                    });
                    continue;
                }

                const cleaned = stripToolCallArtifacts(aiText);
                if (cleaned) return cleaned;
                if (executedSteps.length > 0) return buildFallbackActionSummary(executedSteps);
                return cleaned;
            }

            const stepResults = [];
            for (const toolCall of toolCalls) {
                const sig = `${toolCall.name}:${JSON.stringify(toolCall.arguments)}`;
                const prevCount = callSignatures.get(sig) || 0;
                callSignatures.set(sig, prevCount + 1);

                let toolOutput;
                if (prevCount >= MAX_CONSECUTIVE_DUPLICATE_CALLS) {
                    toolOutput = {
                        error: `Loop terdeteksi: tool "${toolCall.name}" dengan argumen yang sama persis sudah dipanggil ${prevCount + 1} kali. Ubah pendekatan atau segera beri jawaban akhir berdasarkan hasil sebelumnya.`
                    };
                } else {
                    const publicFn = PUBLIC_TOOLS[toolCall.name];
                    const ownerFn = OWNER_SERVER_TOOLS[toolCall.name];

                    if (publicFn) {
                        if (toolCall.name === 'web_search' || toolCall.name === 'fetch_webpage') {
                            updateProgressReaction('🌐');
                        } else {
                            updateProgressReaction('⚙️');
                        }
                        console.log(`[AIAgent] Step ${step} eksekusi tool publik: ${toolCall.name}`, toolCall.arguments);
                        toolOutput = await publicFn(toolCall.arguments, { sock, m, msgData, remoteJid, isOwner });
                    } else if (ownerFn) {
                        if (!isOwner) {
                            toolOutput = { error: `Akses ditolak: Tool "${toolCall.name}" hanya tersedia untuk Owner Bot.` };
                        } else {
                            updateProgressReaction('⚙️');
                            console.log(`[AIAgent] Step ${step} eksekusi tool owner: ${toolCall.name}`, toolCall.arguments);
                            toolOutput = await ownerFn(toolCall.arguments, { sock, m, msgData, remoteJid, isOwner });
                        }
                    } else {
                        toolOutput = { error: `Tool "${toolCall.name}" tidak dikenal.` };
                    }
                }

                executedSteps.push({
                    name: toolCall.name,
                    arguments: toolCall.arguments,
                    output: toolOutput
                });
                stepResults.push(`<tool_result name="${toolCall.name}">\n${truncateText(JSON.stringify(toolOutput, null, 2))}\n</tool_result>`);
            }

            if (parseErrors.length > 0) {
                stepResults.push(`[Catatan format]: Sebagian blok tool_call gagal di-parse:\n${parseErrors.join('\n')}`);
            }

            messages.push({ role: 'assistant', content: aiText });
            messages.push({
                role: 'user',
                content: `${stepResults.join('\n\n')}\n\nGunakan hasil tool di atas untuk melanjutkan langkah berikutnya atau memberikan jawaban akhir yang rapi.`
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

            const cleanedFinal = stripToolCallArtifacts(finalReply);
            return cleanedFinal || buildFallbackActionSummary(executedSteps);
        } catch (finalErr) {
            if (executedSteps.length > 0) {
                return buildFallbackActionSummary(executedSteps, finalErr.message);
            }
            throw finalErr;
        }
    } finally {
        if (onActions && executedSteps.length > 0) {
            onActions(executedSteps, summarizeExecutedStepsForHistory(executedSteps));
        }
    }
}

export { parseToolCalls, stripToolCallArtifacts };
