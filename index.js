import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } from 'baileys';
import chalk from 'chalk';
import pino from 'pino';
import config from './config.js';
import sequelize from './databases/connector.js';
import qrcode from 'qrcode-terminal';
import botHandler from './middlewares/handler.js';
import { extractMessageData } from './libs/adapter/messageAdapter.js';
import { logMessage } from './libs/console.js';
import fs from 'fs';
import { startCronJobs } from './libs/cronjob.js';
import Group from './databases/orm/Group.js';
import { getGroupMetadata, setGroupMetadata, clearGroupCache, deleteGroupMetadata } from './libs/groupCache.js';
import { cacheMessage, getCachedMessage, clearMessageCache } from './libs/messageCache.js';
import Setting from './databases/orm/Setting.js';

import express from 'express';
import { setWhatsAppSocket, resetSocket } from './libs/socket-manager.js';
import whatsappRouter from './api/whatsapp-gateway-api.js';
import { trackMessage } from './plugins/group/group-topchat.js';
import { initTaskChannel, handleIncomingChannelMessage } from './libs/channel-archive.js';

const startTime = Math.floor(Date.now() / 1000);

// Pastikan inisialisasi database hanya berjalan sekali di luar loop agar tidak memanggil berkali-kali saat reconnect
let isDbConnected = false;

// Guard agar tidak terjadi multiple concurrent socket / reconnect bertumpuk
let activeSock = null;
let isConnecting = false;
let reconnectTimer = null;

// Exponential backoff untuk reconnect — mencegah ban akun karena terlalu agresif
let reconnectDelay = 2000;
const MAX_RECONNECT_DELAY = 60000;

process.on('unhandledRejection', (reason) => {
    console.error('[Process UnhandledRejection]:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('[Process UncaughtException]:', err);
});

function scheduleReconnect(delayMs) {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
    }
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp();
    }, delayMs);
}

function cleanupSocket(sock) {
    if (!sock) return;
    try {
        sock.ev?.removeAllListeners();
    } catch { }
    try {
        sock.end(undefined);
    } catch { }
    try {
        sock.ws?.close();
    } catch { }
}

/**
 * Sinkronisasi semua grup yang diikuti bot ke database secara otomatis.
 * Menggunakan groupFetchAllParticipating untuk menghindari spam request (rate limit).
 */
async function syncGroups(sock) {
    try {
        console.log('⏳ Sedang menyinkronkan data grup ke database...');
        const groups = await sock.groupFetchAllParticipating();
        const groupJids = Object.keys(groups);

        // Populasikan cache segera agar middleware bisa langsung menggunakan data yang ada
        for (const jid of groupJids) {
            setGroupMetadata(jid, groups[jid]);
        }

        let newGroups = 0;
        let updatedGroups = 0;

        for (const jid of groupJids) {
            const groupData = groups[jid];
            const [group, created] = await Group.findOrCreate({
                where: { jid: jid },
                defaults: {
                    name: groupData.subject,
                    is_welcome: false,
                    is_ban: false
                }
            });

            if (created) {
                newGroups++;
            } else if (group.name !== groupData.subject) {
                await group.update({ name: groupData.subject });
                updatedGroups++;
            }
        }

        if (newGroups > 0 || updatedGroups > 0) {
            console.log(`✅ Sinkronisasi grup selesai! (${newGroups} baru, ${updatedGroups} diperbarui)`);
        } else {
            console.log('✅ Data grup sudah sesuai dengan database.');
        }
    } catch (e) {
        console.error('❌ Gagal sinkronisasi grup:', e.message);
    }
}

async function connectToWhatsApp() {
    if (isConnecting) return;
    isConnecting = true;

    try {
        // Mengecek dan melakukan sinkronisasi database (Auto Migrate layaknya Laravel)
        if (!isDbConnected) {
            try {
                await sequelize.authenticate();
                console.log('✅ Database terhubung!');

                await sequelize.sync({ alter: true });
                console.log('✅ Database berhasil di-synchronize (Migrations selesai).');

                // Inisialisasi Setting default jika belum ada
                await Setting.findOrCreate({
                    where: { id: 1 },
                    defaults: { is_public: true, is_register: true, is_gconly: false }
                });

                isDbConnected = true;

                // Inisialisasi jadwal Cron (Reset limit harian dll)
                startCronJobs();
            } catch (error) {
                console.error('❌ Gagal menghubungkan ke database:', error.message);
                scheduleReconnect(5000);
                return;
            }
        }

        // Bersihkan socket lama jika masih tersisa sebelum membuat socket baru
        if (activeSock) {
            cleanupSocket(activeSock);
            activeSock = null;
        }

        // Fetch and use the latest WhatsApp Web version from Baileys
        const { version: waVersion, isLatest } = await fetchLatestBaileysVersion().catch(err => {
            console.error('Failed to fetch latest Baileys version:', err);
            return { version: undefined, isLatest: false };
        });

        if (waVersion) {
            const verStr = waVersion.join('.');
            console.log(chalk.cyan(`Using WhatsApp Web version: v${verStr} (${isLatest ? 'latest' : 'fallback'})`));
        }

        // Konfigurasi Session
        const { state, saveCreds } = await useMultiFileAuthState('sessions');

        // Koneksi Baileys
        const sock = makeWASocket({
            auth: state,
            logger: pino({ level: 'error' }),
            version: waVersion,
            browser: Browsers.macOS('Safari'),
            printQRInTerminal: false,
            markOnlineOnConnect: true,
            keepAliveIntervalMs: 30000,
            connectTimeoutMs: 60000,
            retryRequestDelayMs: 5000,
            maxMsgRetryCount: 5,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            cachedGroupMetadata: async (jid) => getGroupMetadata(jid),
            getMessage: async (key) => getCachedMessage(key?.id)?.message || undefined,
        });

        activeSock = sock;

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            // Abaikan event dari socket lama yang sudah digantikan
            if (activeSock !== sock) return;

            const { connection, lastDisconnect, qr } = update;

            // Menampilkan QR
            if (qr) {
                console.log('\nScan QR Code ini menggunakan WhatsApp Anda:');
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'close') {
                const reason = lastDisconnect?.error?.output?.statusCode;
                const errMsg = lastDisconnect?.error?.message || '';
                console.log(`Koneksi terputus. Alasan: ${reason || 'unknown'} ${errMsg ? `(${errMsg})` : ''}`);

                // Bersihkan socket dan cache saat disconnect untuk membebaskan memori
                cleanupSocket(sock);
                if (activeSock === sock) {
                    activeSock = null;
                }
                resetSocket();
                clearGroupCache();
                clearMessageCache();

                if (reason === DisconnectReason.loggedOut) {
                    console.log('Sesi telah kedaluwarsa atau dilogout. Menghapus session...');
                    if (fs.existsSync('sessions')) {
                        fs.rmSync('sessions', { recursive: true, force: true });
                    }
                    reconnectDelay = 2000;
                    scheduleReconnect(2000);
                } else {
                    const delay = reason === DisconnectReason.restartRequired ? 1000 : reconnectDelay;
                    console.log(`Mencoba menyambungkan kembali dalam ${delay / 1000} detik...`);
                    scheduleReconnect(delay);
                    if (reason !== DisconnectReason.restartRequired) {
                        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
                    }
                }
            } else if (connection === 'open') {
                console.log('✅ Bot berhasil terhubung ke WhatsApp! Sedang menyinkronkan data...');

                // Reset delay backoff karena sudah berhasil connect
                reconnectDelay = 2000;

                // Register socket ke API gateway
                setWhatsAppSocket(sock);

                // Inisialisasi & backfill saluran tugas WA secara non-blocking di background
                initTaskChannel(sock).catch(err => console.error('[ChannelArchive Init Error]:', err.message));

                // Tunggu sinkronisasi awal maksimal 3 detik agar cache terisi sebelum melayani pesan
                const syncPromise = syncGroups(sock);
                await Promise.race([
                    syncPromise,
                    new Promise(resolve => setTimeout(resolve, 3000))
                ]);

                console.log('✅ Bot siap digunakan!');
            }
        });

        // Event Handler Pesan Masuk via Middleware
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (activeSock !== sock) return;
            // 'notify' = pesan baru saat online, 'append' = pesan offline yang baru masuk setelah bot reconnect
            if (type !== 'notify' && type !== 'append') return;

            for (const m of messages) {
                if (!m.message) continue;

                // Tangkap & arsipkan pesan dari saluran WA (@newsletter) tanpa meneruskannya ke botHandler
                if (m.key?.remoteJid?.endsWith('@newsletter')) {
                    handleIncomingChannelMessage(sock, m).catch(err => console.error('[ChannelArchive Error]:', err.message));
                    continue;
                }

                // Simpan pesan ke cache agar getMessage bisa melayani retry dekripsi & media
                cacheMessage(m);

                // Abaikan pesan yang dikirim sebelum bot dinyalakan agar tidak spam saat reconnect
                const msgTime = m.messageTimestamp
                    ? (typeof m.messageTimestamp === 'number' ? m.messageTimestamp : Number(m.messageTimestamp))
                    : 0;
                if (msgTime && msgTime < startTime - 30) continue;

                // Abaikan pesan sistem/dummy messageContextInfo atau senderKeyDistributionMessage agar tidak membebani log
                const msgData = extractMessageData(m, sock);

                // Abaikan pesan sistem/metadata/protokol agar tidak mengganggu log dan eksekusi
                const protocolTypes = ['messageContextInfo', 'senderKeyDistributionMessage', 'protocolMessage', 'peerDataOperationRequestMessage'];
                if (protocolTypes.includes(msgData.messageType)) continue;

                // Jika pesan berasal dari bot sendiri (balasan atau owner ngetik dari nomor bot)
                if (m.key.fromMe) {
                    logMessage(sock, msgData);

                    // Jika bot ngetik command sendiri, biarkan lanjut ke handler
                    if (!msgData.commandName) continue;
                } else {
                    logMessage(sock, msgData);
                }

                // Tracking jumlah pesan member grup (non-blocking, fire-and-forget)
                if (msgData.isGroup && !m.key.fromMe) {
                    trackMessage(msgData.remoteJid, msgData.senderJid, msgData.pushName)
                        .catch(err => console.error('[TrackMsg Error]', err.message));
                }

                // Limpahkan pesan masuk ke handler secara paralel agar tidak saling menunggu (non-blocking)
                botHandler(sock, m, msgData).catch(err => console.error('Handler Error:', err));
            }
        });

        // Deteksi Grup Baru secara Real-time
        sock.ev.on('groups.upsert', async (groups) => {
            if (activeSock !== sock) return;
            for (const group of groups) {
                try {
                    const [record, created] = await Group.findOrCreate({
                        where: { jid: group.id },
                        defaults: {
                            name: group.subject,
                            is_welcome: false,
                            is_ban: false
                        }
                    });
                    if (created) {
                        console.log(`✨ Terdeteksi masuk ke grup baru: ${group.subject} (${group.id}) - Berhasil didaftarkan ke database.`);
                    }

                    // Update Cache Metadata
                    const metadata = await sock.groupMetadata(group.id);
                    setGroupMetadata(group.id, metadata);
                } catch (e) {
                    console.error('❌ Gagal mendaftarkan grup baru dari upsert:', e.message);
                }
            }
        });

        sock.ev.on('groups.update', async (updates) => {
            if (activeSock !== sock) return;
            for (const update of updates) {
                if (update?.id) {
                    deleteGroupMetadata(update.id);
                }
            }
        });

        sock.ev.on('group-participants.update', async (update) => {
            if (activeSock !== sock) return;
            if (update?.id) {
                deleteGroupMetadata(update.id);
                // Refresh metadata grup di background agar status promote/demote admin langsung terbaca
                sock.groupMetadata(update.id)
                    .then((meta) => {
                        if (meta && Array.isArray(meta.participants)) {
                            setGroupMetadata(update.id, meta);
                        }
                    })
                    .catch(() => { });
            }
            const { plugins } = await import('./libs/hot-reload.js');
            for (const plugin of plugins) {
                if (plugin.onParticipantsUpdate) {
                    await plugin.onParticipantsUpdate(sock, update);
                }
            }
        });
    } catch (err) {
        console.error('❌ Error saat menghubungkan ke WhatsApp:', err.message);
        scheduleReconnect(reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
    } finally {
        isConnecting = false;
    }
}

// ============================================
// SETUP EXPRESS API GATEWAY
// ============================================
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Register WhatsApp API routes
app.use('/api/whatsapp', whatsappRouter);

// Root info endpoint
app.get('/', (req, res) => {
    res.json({
        success: true,
        message: 'Nexure WhatsApp API Gateway is active & running! (˶˃ ᵕ ˂˶) ✨',
        endpoints: {
            health: 'GET /health',
            whatsappStatus: 'GET /api/whatsapp/status (Headers: x-api-key: <key>)',
            sendText: 'POST /api/whatsapp/send-text (Headers: x-api-key: <key>)',
            sendBulk: 'POST /api/whatsapp/send-bulk (Headers: x-api-key: <key>)'
        }
    });
});

// Health check endpoint
app.get('/health', (req, res) => {
    res.json({ status: 'ok', message: 'Bot API running' });
});

// Start Express server
const server = app.listen(PORT, () => {
    console.log(`🌐 API Gateway running on http://localhost:${PORT}`);
    console.log(`📡 WhatsApp API available at http://localhost:${PORT}/api/whatsapp`);
});

connectToWhatsApp();
