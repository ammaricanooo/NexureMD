import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import axios from 'axios';
import { proto, downloadContentFromMessage, getBinaryNodeChild, S_WHATSAPP_NET } from 'baileys';
import { extension as mimeExtension, lookup as mimeLookup } from 'mime-types';
import config from '../config.js';
import { unwrapMessage, getMessageType, getMessageContent } from './adapter/messageUnwrapper.js';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'channel_media');
const STORE_PATH = path.join(DATA_DIR, 'channel_tasks.json');

const SYNC_COOLDOWN_MS = 15 * 1000;
const QUERY_TIMEOUT_MS = 15 * 1000;
const MAX_BACKFILL_PAGES = 15; // 15 x 100 = hingga 1500 pesan riwayat
const PAGE_SIZE = 100;
const DEFAULT_MEDIA_HOST = 'https://mmg.whatsapp.net';

let storeState = null;
let lastSyncAtMs = 0;
let isSyncing = false;

function ensureDirs() {
    if (!fs.existsSync(MEDIA_DIR)) {
        fs.mkdirSync(MEDIA_DIR, { recursive: true });
    }
}

function extractInviteCode(input) {
    const raw = String(input || '').trim();
    if (!raw) return '';
    const match = raw.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
    if (match) return match[1];
    return raw.replace(/[^A-Za-z0-9_-]/g, '');
}

function formatDateWib(unixSec) {
    if (!unixSec) return '-';
    try {
        return new Date(Number(unixSec) * 1000).toLocaleString('id-ID', {
            timeZone: 'Asia/Jakarta',
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        }) + ' WIB';
    } catch {
        return new Date(Number(unixSec) * 1000).toISOString();
    }
}

function loadStore() {
    if (storeState) return storeState;
    ensureDirs();
    try {
        if (fs.existsSync(STORE_PATH)) {
            const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8'));
            if (parsed && Array.isArray(parsed.messages)) {
                storeState = {
                    channel: parsed.channel || {},
                    messages: parsed.messages
                };
                return storeState;
            }
        }
    } catch (err) {
        console.warn('[ChannelArchive] Gagal membaca arsip channel:', err.message);
    }
    storeState = { channel: {}, messages: [] };
    return storeState;
}

function saveStore() {
    ensureDirs();
    const store = loadStore();
    store.messages.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0) || (Number(b.serverId) || 0) - (Number(a.serverId) || 0));
    const tmpPath = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
    fs.renameSync(tmpPath, STORE_PATH);
}

function isSafeWhatsAppMediaUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        return u.protocol === 'https:' && /(?:^|\.)(?:whatsapp\.net|fbcdn\.net)$/i.test(u.hostname);
    } catch {
        return false;
    }
}

function detectExtension(mimeType, fileName, category) {
    if (fileName) {
        const ext = path.extname(fileName).toLowerCase().replace(/^\./, '');
        if (ext && /^[a-z0-9]{1,8}$/.test(ext)) return ext;
    }
    if (mimeType) {
        const cleanMime = String(mimeType).split(';')[0].trim().toLowerCase();
        const guessed = mimeExtension(cleanMime);
        if (guessed) return guessed;
    }
    if (category === 'image') return 'jpg';
    if (category === 'video') return 'mp4';
    if (category === 'audio') return 'ogg';
    if (category === 'sticker') return 'webp';
    return 'bin';
}

function extractMediaMeta(unwrapped, msgType) {
    const mediaMap = {
        imageMessage: { category: 'image', downloadType: 'image' },
        videoMessage: { category: 'video', downloadType: 'video' },
        ptvMessage: { category: 'video', downloadType: 'video' },
        audioMessage: { category: 'audio', downloadType: 'audio' },
        stickerMessage: { category: 'sticker', downloadType: 'image' },
        documentMessage: { category: 'document', downloadType: 'document' }
    };

    const spec = mediaMap[msgType];
    if (!spec) return null;

    const mediaObj = unwrapped?.[msgType];
    if (!mediaObj) return null;

    return {
        ...spec,
        mediaObj,
        mimetype: mediaObj.mimetype || '',
        fileName: mediaObj.fileName || ''
    };
}

/**
 * Mengunduh media dari pesan Channel (Newsletter).
 * Mendukung baik media terenkripsi (memiliki mediaKey) maupun media publik tanpa enkripsi (directPath CDN).
 */
async function downloadChannelMedia(mediaInfo, recordId) {
    ensureDirs();
    const { mediaObj, downloadType, category, mimetype, fileName } = mediaInfo;
    const ext = detectExtension(mimetype, fileName, category);
    const safeId = String(recordId).replace(/[^A-Za-z0-9_-]/g, '_');
    const localFileName = `${safeId}.${ext}`;
    const fullPath = path.join(MEDIA_DIR, localFileName);

    // Jika file sudah pernah diunduh sebelumnya, langsung pakai
    if (fs.existsSync(fullPath)) {
        const stat = fs.statSync(fullPath);
        if (stat.size > 0) {
            return {
                category,
                fileName: fileName || localFileName,
                mimetype: mimetype || mimeLookup(localFileName) || 'application/octet-stream',
                localFileName,
                size: stat.size
            };
        }
    }

    let buffer = null;

    // 1. Jika memiliki mediaKey -> gunakan dekripsi Baileys standar
    if (mediaObj.mediaKey && (mediaObj.directPath || mediaObj.url)) {
        try {
            const stream = await downloadContentFromMessage(mediaObj, downloadType);
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            const candidate = Buffer.concat(chunks);
            if (candidate.length > 0) buffer = candidate;
        } catch (err) {
            console.warn(`[ChannelArchive] Dekripsi mediaKey gagal (${safeId}), mencoba unduh langsung CDN:`, err.message);
        }
    }

    // 2. Fallback / Jalur utama untuk media Newsletter publik tanpa enkripsi
    if (!buffer) {
        let downloadUrl = '';
        if (mediaObj.directPath && String(mediaObj.directPath).startsWith('/')) {
            downloadUrl = `${DEFAULT_MEDIA_HOST}${mediaObj.directPath}`;
        } else if (mediaObj.url && isSafeWhatsAppMediaUrl(mediaObj.url)) {
            downloadUrl = mediaObj.url;
        }

        if (downloadUrl) {
            try {
                const res = await axios.get(downloadUrl, {
                    responseType: 'arraybuffer',
                    timeout: 30000,
                    maxContentLength: 30 * 1024 * 1024
                });
                const candidate = Buffer.from(res.data);
                if (candidate.length > 0) buffer = candidate;
            } catch (err) {
                console.warn(`[ChannelArchive] Gagal unduh CDN langsung (${safeId}):`, err.message);
            }
        }
    }

    if (!buffer || buffer.length === 0) return null;

    await fsp.writeFile(fullPath, buffer);
    return {
        category,
        fileName: fileName || localFileName,
        mimetype: mimetype || mimeLookup(localFileName) || 'application/octet-stream',
        localFileName,
        size: buffer.length
    };
}

function getExtraNewsletterText(unwrapped, msgType) {
    const base = getMessageContent(unwrapped, msgType) || '';
    if (base.trim()) return base.trim();
    if (msgType === 'documentMessage') return (unwrapped.documentMessage?.title || unwrapped.documentMessage?.fileName || '').trim();
    if (msgType === 'pollCreationMessage' || msgType === 'pollCreationMessageV3') {
        const poll = unwrapped[msgType];
        const opts = (poll?.options || []).map((o) => o.optionName).filter(Boolean).join(' | ');
        return `[Polling] ${poll?.name || ''}${opts ? ` (${opts})` : ''}`.trim();
    }
    return '';
}

async function upsertDecodedMessage(rawMsg, { serverId, messageId, timestamp }) {
    if (!rawMsg) return { added: false, updated: false };

    let unwrapped = unwrapMessage(rawMsg);
    let isEdit = false;
    let targetServerId = unwrapped?.protocolMessage?.key?.server_id || rawMsg?.protocolMessage?.key?.server_id || '';

    // Tangani pesan saluran yang diedit (termasuk yang terbungkus berlapis editedMessage -> protocolMessage.editedMessage)
    for (let i = 0; i < 5; i++) {
        if (unwrapped?.protocolMessage?.editedMessage) {
            if (!targetServerId && unwrapped.protocolMessage?.key?.server_id) {
                targetServerId = unwrapped.protocolMessage.key.server_id;
            }
            unwrapped = unwrapMessage(unwrapped.protocolMessage.editedMessage);
            isEdit = true;
        } else if (unwrapped?.editedMessage?.message) {
            unwrapped = unwrapMessage(unwrapped.editedMessage.message);
            isEdit = true;
        } else {
            break;
        }
    }

    const msgType = getMessageType(unwrapped);
    if (!msgType || ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo'].includes(msgType)) {
        return { added: false, updated: false };
    }

    const text = getExtraNewsletterText(unwrapped, msgType);
    const mediaInfo = extractMediaMeta(unwrapped, msgType);

    if (!text && !mediaInfo) {
        return { added: false, updated: false };
    }

    targetServerId = targetServerId || serverId || '';
    const id = String(targetServerId || messageId || `${timestamp}_${Math.random().toString(36).slice(2, 8)}`);
    const store = loadStore();
    const existing = store.messages.find((item) => item.id === id || (targetServerId && item.serverId === String(targetServerId)));

    // Jika pesan sudah ada dan media sudah tersimpan (atau tidak ada media)
    if (existing && (!mediaInfo || existing.media?.localFileName)) {
        if (text && (isEdit || !existing.text || text !== existing.text)) {
            existing.text = text;
            if (timestamp && Number(timestamp) > (Number(existing.timestamp) || 0)) {
                existing.timestamp = Number(timestamp);
                existing.dateWib = formatDateWib(Number(timestamp));
            }
            return { added: false, updated: true, record: existing };
        }
        return { added: false, updated: false, record: existing };
    }

    let savedMedia = existing?.media || null;
    if (mediaInfo && !savedMedia?.localFileName) {
        savedMedia = await downloadChannelMedia(mediaInfo, id);
    }

    const ts = Number(timestamp) || Math.floor(Date.now() / 1000);
    const record = {
        id,
        serverId: targetServerId ? String(targetServerId) : (existing?.serverId || ''),
        timestamp: ts,
        dateWib: formatDateWib(ts),
        type: msgType,
        text,
        media: savedMedia
    };

    if (existing) {
        Object.assign(existing, record);
        return { added: false, updated: true, record: existing };
    }

    store.messages.push(record);
    return { added: true, updated: false, record };
}

function collectNodesByTag(node, targetTag, out = [], depth = 0) {
    if (!node || depth > 8) return out;
    if (Array.isArray(node)) {
        for (const item of node) collectNodesByTag(item, targetTag, out, depth + 1);
        return out;
    }
    if (typeof node !== 'object') return out;
    if (node.tag === targetTag) {
        out.push(node);
        return out;
    }
    if (Array.isArray(node.content)) {
        for (const child of node.content) collectNodesByTag(child, targetTag, out, depth + 1);
    }
    return out;
}

function describeNodeShape(node, depth = 0) {
    if (!node || depth > 4) return '';
    if (Array.isArray(node)) {
        return node.slice(0, 6).map((c) => describeNodeShape(c, depth)).filter(Boolean).join(', ');
    }
    if (typeof node !== 'object') {
        return node instanceof Uint8Array ? `<bytes:${node.length}>` : typeof node;
    }
    const attrText = node.attrs
        ? (node.tag === 'error'
            ? Object.entries(node.attrs).map(([k, v]) => `${k}=${v}`).join(',')
            : Object.keys(node.attrs).join(','))
        : '';
    const inner = Array.isArray(node.content)
        ? `[${node.content.slice(0, 5).map((c) => describeNodeShape(c, depth + 1)).join('; ')}${node.content.length > 5 ? `; +${node.content.length - 5}` : ''}]`
        : (node.content instanceof Uint8Array ? `<bytes:${node.content.length}>` : '');
    return `<${node.tag || '?'}${attrText ? `(${attrText})` : ''}>${inner}`;
}

function decodeNewsletterPayload(bytes) {
    try {
        const msg = proto.Message.decode(bytes);
        const unwrapped = unwrapMessage(msg);
        const t = getMessageType(unwrapped);
        if ((t && getMessageContent(unwrapped, t)) || extractMediaMeta(unwrapped, t) || unwrapped.protocolMessage || unwrapped.editedMessage) {
            return msg;
        }
    } catch { }

    try {
        const info = proto.WebMessageInfo.decode(bytes);
        if (info?.message) return info.message;
    } catch { }

    try {
        return proto.Message.decode(bytes);
    } catch {
        return null;
    }
}

function parseNewsletterFetchNodes(iqResult) {
    // Cari node <message> secara rekursif agar tahan terhadap variasi struktur
    // (<iq><messages><message>, <iq><message_updates><messages><message>, dsb.)
    const msgNodes = collectNodesByTag(iqResult, 'message');
    const parsed = [];

    for (const node of msgNodes) {
        const serverId = node?.attrs?.server_id || '';
        const messageId = node?.attrs?.id || '';
        const timestamp = Number(node?.attrs?.t) || 0;
        const plaintextNode = getBinaryNodeChild(node, 'plaintext');
        const rawBytes = plaintextNode?.content || (node?.content instanceof Uint8Array ? node.content : null);
        if (!rawBytes) continue;

        try {
            const bytes = rawBytes instanceof Uint8Array ? rawBytes : Buffer.from(rawBytes);
            const decoded = decodeNewsletterPayload(bytes);
            if (decoded) {
                parsed.push({ serverId, messageId, timestamp, message: decoded });
            }
        } catch (err) {
            console.warn(`[ChannelArchive] Gagal decode protobuf pesan channel ${serverId}:`, err.message);
        }
    }

    return parsed;
}

function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
        Promise.resolve(promise).then(
            (val) => {
                clearTimeout(timer);
                resolve(val);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            }
        );
    });
}

async function queryNewsletterMessagesNode(sock, attrs) {
    return sock.query({
        tag: 'iq',
        attrs: {
            id: sock.generateMessageTag(),
            type: 'get',
            xmlns: 'newsletter',
            to: S_WHATSAPP_NET
        },
        content: [{ tag: 'messages', attrs }]
    }, QUERY_TIMEOUT_MS);
}

async function queryNewsletterUpdatesNode(sock, jid, attrs) {
    return sock.query({
        tag: 'iq',
        attrs: {
            id: sock.generateMessageTag(),
            type: 'get',
            xmlns: 'newsletter',
            to: jid
        },
        content: [{ tag: 'message_updates', attrs }]
    }, QUERY_TIMEOUT_MS);
}

async function fetchOlderNewsletterPage(sock, strategy, { jid, inviteCode, count, beforeServerId }) {
    if (typeof sock.query === 'function' && typeof sock.generateMessageTag === 'function' && beforeServerId) {
        if (strategy === 'messages_jid') {
            const raw = await queryNewsletterMessagesNode(sock, {
                type: 'jid',
                jid,
                count: String(count),
                before: String(beforeServerId)
            });
            return parseNewsletterFetchNodes(raw);
        }
        if (strategy === 'messages_invite' && inviteCode) {
            const raw = await queryNewsletterMessagesNode(sock, {
                type: 'invite',
                key: inviteCode,
                count: String(count),
                before: String(beforeServerId)
            });
            return parseNewsletterFetchNodes(raw);
        }
        const raw = await queryNewsletterUpdatesNode(sock, jid, {
            count: String(count),
            before: String(beforeServerId)
        });
        return parseNewsletterFetchNodes(raw);
    }
    const result = await withTimeout(sock.newsletterFetchMessages(jid, count), QUERY_TIMEOUT_MS, 'newsletterFetchMessages');
    return parseNewsletterFetchNodes(result);
}

/**
 * Mengambil seluruh riwayat pesan saluran yang tersedia (paginasi mundur sampai habis)
 */
export async function syncChannelHistory(sock, targetJid = null, { force = false } = {}) {
    const store = loadStore();
    const jid = targetJid || store.channel?.jid;
    if (!sock || !jid) {
        return { error: 'Saluran WhatsApp belum terhubung atau JID tidak ditemukan.' };
    }
    if (isSyncing) {
        return { skipped: true, message: 'Sinkronisasi saluran sedang berjalan.', totalStored: store.messages.length };
    }
    if (!force && Date.now() - lastSyncAtMs < SYNC_COOLDOWN_MS) {
        return { skipped: true, message: 'Baru saja disinkronkan.', totalStored: store.messages.length };
    }

    isSyncing = true;
    lastSyncAtMs = Date.now();
    let addedCount = 0;
    let updatedCount = 0;
    let fetchedTotal = 0;
    let activeStrategy = 'message_updates_default';
    const diagnostics = [];

    const inviteCode = store.channel?.invite || extractInviteCode(config.TASK_CHANNEL_INVITE);
    const canRawQuery = typeof sock.query === 'function' && typeof sock.generateMessageTag === 'function';
    console.log(`[ChannelArchive] Sinkronisasi dimulai untuk ${store.channel?.name || jid} (${jid})...`);

    try {
        const seenServerIds = new Set();
        let beforeCursor = null;

        for (let page = 0; page < MAX_BACKFILL_PAGES; page++) {
            let batch = [];

            if (page === 0) {
                const attempts = [];
                // Prioritas utama: IQ <messages type="jid"> ke S_WHATSAPP_NET (sesuai protokol WA / whatsmeow GetNewsletterMessages)
                // karena sock.newsletterFetchMessages di Baileys 7.1.1 mengirim <message_updates> (hanya update/reaksi).
                if (canRawQuery) {
                    attempts.push({
                        name: 'messages_jid',
                        run: () => queryNewsletterMessagesNode(sock, { type: 'jid', jid, count: String(PAGE_SIZE) })
                    });
                    if (inviteCode) {
                        attempts.push({
                            name: 'messages_invite',
                            run: () => queryNewsletterMessagesNode(sock, { type: 'invite', key: inviteCode, count: String(PAGE_SIZE) })
                        });
                    }
                }
                if (typeof sock.newsletterFetchMessages === 'function' || canRawQuery) {
                    attempts.push({
                        name: 'message_updates_default',
                        run: () => canRawQuery
                            ? queryNewsletterUpdatesNode(sock, jid, { count: String(PAGE_SIZE) })
                            : withTimeout(sock.newsletterFetchMessages(jid, PAGE_SIZE), QUERY_TIMEOUT_MS, 'message_updates_default')
                    });
                    attempts.push({
                        name: 'message_updates_since0',
                        run: () => canRawQuery
                            ? queryNewsletterUpdatesNode(sock, jid, { count: String(PAGE_SIZE), since: '0' })
                            : withTimeout(sock.newsletterFetchMessages(jid, PAGE_SIZE, 0), QUERY_TIMEOUT_MS, 'message_updates_since0')
                    });
                    attempts.push({
                        name: 'message_updates_after1',
                        run: () => canRawQuery
                            ? queryNewsletterUpdatesNode(sock, jid, { count: String(PAGE_SIZE), after: '1' })
                            : withTimeout(sock.newsletterFetchMessages(jid, PAGE_SIZE, undefined, '1'), QUERY_TIMEOUT_MS, 'message_updates_after1')
                    });
                }

                for (const attempt of attempts) {
                    try {
                        const raw = await attempt.run();
                        const shape = describeNodeShape(raw);
                        const parsed = parseNewsletterFetchNodes(raw);
                        if (parsed.length > 0) {
                            activeStrategy = attempt.name;
                            batch = parsed;
                            console.log(`[ChannelArchive] Strategi "${attempt.name}" berhasil mengambil ${parsed.length} pesan dari ${jid}.`);
                            break;
                        }
                        diagnostics.push(`${attempt.name}: 0 pesan ${shape || '(kosong)'}`);
                    } catch (attemptErr) {
                        diagnostics.push(`${attempt.name}: ERROR ${attemptErr.message}`);
                    }
                }

                if (batch.length === 0) {
                    console.warn(`[ChannelArchive] 0 pesan ter-parse dari ${jid}. Diagnostik: ${diagnostics.join(' | ')}`);
                }
            } else {
                batch = await fetchOlderNewsletterPage(sock, activeStrategy, { jid, inviteCode, count: PAGE_SIZE, beforeServerId: beforeCursor });
            }

            if (!batch || batch.length === 0) break;

            let newInBatch = 0;
            let minNumericServerId = null;

            for (const item of batch) {
                const sid = String(item.serverId || '');
                if (sid && !seenServerIds.has(sid)) {
                    seenServerIds.add(sid);
                    newInBatch++;
                }
                const numSid = Number(sid);
                if (!Number.isNaN(numSid) && numSid > 0) {
                    if (minNumericServerId === null || numSid < minNumericServerId) {
                        minNumericServerId = numSid;
                    }
                }

                fetchedTotal++;
                const res = await upsertDecodedMessage(item.message, item);
                if (res.added) addedCount++;
                if (res.updated) updatedCount++;
            }

            if (newInBatch === 0 || minNumericServerId === null || batch.length < PAGE_SIZE) {
                break;
            }

            if (beforeCursor !== null && minNumericServerId >= Number(beforeCursor)) {
                break;
            }
            beforeCursor = String(minNumericServerId);
        }

        store.channel.lastSyncAt = new Date().toISOString();
        saveStore();

        console.log(`[ChannelArchive] Sinkronisasi selesai: ${fetchedTotal} diperiksa, ${addedCount} baru, ${updatedCount} diperbarui (total arsip: ${store.messages.length}).`);
        const diagText = diagnostics.join(' | ');
        return {
            success: true,
            channelName: store.channel?.name || jid,
            strategy: batchUsedStrategy(fetchedTotal, activeStrategy),
            fetched: fetchedTotal,
            added: addedCount,
            updated: updatedCount,
            totalStored: store.messages.length,
            ...(store.messages.length === 0 && diagText ? { rawShape: diagText } : {})
        };
    } catch (err) {
        console.error('[ChannelArchive] Gagal sinkronisasi riwayat saluran:', err.message);
        return { error: `Gagal menyinkronkan saluran: ${err.message}`, totalStored: store.messages.length };
    } finally {
        isSyncing = false;
    }
}

function batchUsedStrategy(fetchedTotal, strategy) {
    return fetchedTotal > 0 ? strategy : null;
}

/**
 * Menginisialisasi pemantauan saluran tugas saat bot berhasil terhubung ke WhatsApp
 */
export async function initTaskChannel(sock) {
    const inviteCode = extractInviteCode(config.TASK_CHANNEL_INVITE);
    if (!sock || !inviteCode) return null;

    const store = loadStore();

    try {
        const meta = await sock.newsletterMetadata('invite', inviteCode);
        if (!meta?.id) {
            console.warn(`[ChannelArchive] Metadata saluran tidak ditemukan untuk invite: ${inviteCode}`);
            return null;
        }

        const jid = meta.id;
        const name = meta.thread_metadata?.name?.text || meta.name || store.channel?.name || 'Saluran Tugas';
        const description = meta.thread_metadata?.description?.text || meta.description || store.channel?.description || '';

        store.channel = {
            ...store.channel,
            jid,
            invite: inviteCode,
            name,
            description
        };
        saveStore();

        // Otomatis follow jika bot belum mengikuti saluran
        try {
            const role = meta.viewer_metadata?.role;
            if (!role || role === 'GUEST') {
                await sock.newsletterFollow(jid);
                console.log(`[ChannelArchive] Berhasil follow saluran: ${name} (${jid})`);
            }
        } catch (followErr) {
            console.warn('[ChannelArchive] Follow saluran dilewati:', followErr.message);
        }

        // Aktifkan langganan update real-time (batasi 15 detik agar tidak menahan backfill)
        try {
            await withTimeout(sock.subscribeNewsletterUpdates(jid), QUERY_TIMEOUT_MS, 'subscribeNewsletterUpdates');
        } catch (subErr) {
            console.warn('[ChannelArchive] Subscribe update saluran gagal:', subErr.message);
        }

        // Backfill seluruh pesan lama yang tersedia
        await syncChannelHistory(sock, jid, { force: true });
        return store.channel;
    } catch (err) {
        console.error('[ChannelArchive] Gagal inisialisasi saluran tugas:', err.message);
        return null;
    }
}

/**
 * Menangkap pesan baru yang masuk dari saluran (@newsletter) secara real-time
 */
export async function handleIncomingChannelMessage(_sock, m) {
    const remoteJid = m?.key?.remoteJid || '';
    if (!remoteJid.endsWith('@newsletter')) return false;

    const store = loadStore();
    if (!store.channel?.jid || remoteJid !== store.channel.jid) {
        return true; // Tetap tahan agar pesan channel lain tidak masuk ke botHandler
    }

    if (!m.message) return true;

    try {
        const res = await upsertDecodedMessage(m.message, {
            serverId: m.key?.server_id || '',
            messageId: m.key?.id || '',
            timestamp: m.messageTimestamp ? Number(m.messageTimestamp) : Math.floor(Date.now() / 1000)
        });

        if (res.added || res.updated) {
            saveStore();
            const preview = (res.record?.text || '[media]').replace(/\s+/g, ' ').slice(0, 60);
            console.log(`[ChannelArchive] Pesan saluran baru disimpan (#${res.record?.id}): ${preview}`);
        }
    } catch (err) {
        console.error('[ChannelArchive] Gagal menyimpan pesan baru saluran:', err.message);
    }

    return true;
}

/**
 * Info ringkas saluran yang dipantau untuk disisipkan ke instruksi AI Agent
 */
export function getTrackedChannelInfo() {
    const store = loadStore();
    return {
        configured: Boolean(config.TASK_CHANNEL_INVITE),
        jid: store.channel?.jid || null,
        name: store.channel?.name || 'Saluran Tugas',
        totalMessages: store.messages.length,
        lastSyncAt: store.channel?.lastSyncAt || null
    };
}

/**
 * Mencari/mengambil daftar pesan tugas dari arsip saluran (read-only)
 */
export function queryChannelMessages({ query = '', limit = 15, onlyWithMedia = false, sinceDays = 0 } = {}) {
    const store = loadStore();
    const maxItems = Math.min(Math.max(Number(limit) || 15, 1), 50);
    const terms = String(query || '')
        .toLowerCase()
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2);
    const minTs = Number(sinceDays) > 0
        ? Math.floor(Date.now() / 1000) - (Number(sinceDays) * 86400)
        : 0;

    let items = store.messages;
    if (minTs > 0) {
        items = items.filter((msg) => (Number(msg.timestamp) || 0) >= minTs);
    }
    if (onlyWithMedia) {
        items = items.filter((msg) => Boolean(msg.media?.localFileName));
    }
    if (terms.length > 0) {
        items = items.filter((msg) => {
            const hay = `${msg.text || ''} ${msg.media?.fileName || ''} ${msg.dateWib || ''}`.toLowerCase();
            return terms.every((t) => hay.includes(t)) || terms.some((t) => hay.includes(t));
        });
        // Prioritaskan pesan yang cocok dengan SEMUA kata kunci
        items.sort((a, b) => {
            const hayA = `${a.text || ''} ${a.media?.fileName || ''}`.toLowerCase();
            const hayB = `${b.text || ''} ${b.media?.fileName || ''}`.toLowerCase();
            const scoreA = terms.filter((t) => hayA.includes(t)).length;
            const scoreB = terms.filter((t) => hayB.includes(t)).length;
            if (scoreB !== scoreA) return scoreB - scoreA;
            return (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0);
        });
    }

    const sliced = items.slice(0, maxItems).map((msg) => ({
        id: msg.id,
        dateWib: msg.dateWib,
        text: msg.text || '(tanpa teks)',
        hasMedia: Boolean(msg.media?.localFileName),
        mediaType: msg.media?.category || null,
        fileName: msg.media?.fileName || null
    }));

    return {
        channelName: store.channel?.name || 'Saluran Tugas',
        totalArchived: store.messages.length,
        lastSyncAt: store.channel?.lastSyncAt || null,
        matchedCount: items.length,
        messages: sliced
    };
}

/**
 * Mengirim gambar/dokumen/video yang tersimpan di arsip saluran ke chat WhatsApp
 * (Hanya boleh membaca file dari MEDIA_DIR — aman untuk semua pengguna!)
 */
export async function sendChannelMedia(sock, remoteJid, quotedM, { messageIds = [], query = '', limit = 5, asDocument = false } = {}) {
    if (!sock || !remoteJid) return { error: 'Konteks WhatsApp tidak tersedia.' };
    const store = loadStore();

    let targets = [];
    if (Array.isArray(messageIds) && messageIds.length > 0) {
        const idSet = new Set(messageIds.map((x) => String(x).trim()));
        targets = store.messages.filter((msg) => msg.media?.localFileName && (idSet.has(msg.id) || idSet.has(msg.serverId)));
    } else if (query) {
        const searchRes = queryChannelMessages({ query, limit: Math.min(Number(limit) || 5, 10), onlyWithMedia: true });
        const idSet = new Set(searchRes.messages.map((x) => x.id));
        targets = store.messages.filter((msg) => msg.media?.localFileName && idSet.has(msg.id));
    } else {
        targets = store.messages.filter((msg) => msg.media?.localFileName).slice(0, Math.min(Number(limit) || 3, 10));
    }

    if (targets.length === 0) {
        return { error: 'Tidak ada gambar/file yang cocok di arsip saluran.' };
    }

    const sent = [];
    const errors = [];

    for (const msg of targets.slice(0, 10)) {
        const safeFile = path.basename(msg.media.localFileName);
        const fullPath = path.join(MEDIA_DIR, safeFile);

        if (!fs.existsSync(fullPath)) {
            errors.push(`#${msg.id}: file lokal tidak ditemukan.`);
            continue;
        }

        try {
            const buffer = await fsp.readFile(fullPath);
            const caption = [
                msg.dateWib ? `📅 ${msg.dateWib}` : '',
                msg.text || ''
            ].filter(Boolean).join('\n').trim();

            const mime = msg.media.mimetype || mimeLookup(safeFile) || 'application/octet-stream';
            const cat = msg.media.category;

            if (!asDocument && cat === 'image') {
                await sock.sendMessage(remoteJid, { image: buffer, mimetype: mime, caption }, { quoted: quotedM });
            } else if (!asDocument && cat === 'video') {
                await sock.sendMessage(remoteJid, { video: buffer, mimetype: mime, caption }, { quoted: quotedM });
            } else if (!asDocument && cat === 'audio') {
                await sock.sendMessage(remoteJid, { audio: buffer, mimetype: mime, ptt: false, fileName: msg.media.fileName || safeFile }, { quoted: quotedM });
            } else if (!asDocument && cat === 'sticker') {
                await sock.sendMessage(remoteJid, { sticker: buffer }, { quoted: quotedM });
            } else {
                await sock.sendMessage(remoteJid, {
                    document: buffer,
                    fileName: msg.media.fileName || safeFile,
                    mimetype: mime,
                    caption
                }, { quoted: quotedM });
            }

            sent.push({ id: msg.id, type: cat, fileName: msg.media.fileName || safeFile, dateWib: msg.dateWib });
        } catch (err) {
            errors.push(`#${msg.id}: ${err.message}`);
        }
    }

    return {
        success: sent.length > 0,
        sentCount: sent.length,
        sent,
        errors: errors.length > 0 ? errors : undefined
    };
}
