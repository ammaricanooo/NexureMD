const messageCache = new Map();
const MAX_CACHE_SIZE = 1000;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 jam

/**
 * Menyimpan pesan masuk ke cache memori untuk keperluan retry dekripsi (getMessage Baileys)
 * dan pemulihan konteks media.
 * @param {object} m
 */
export const cacheMessage = (m) => {
    const id = m?.key?.id;
    if (!id || !m?.message) return;

    if (messageCache.size >= MAX_CACHE_SIZE) {
        const oldestKey = messageCache.keys().next().value;
        if (oldestKey) messageCache.delete(oldestKey);
    }

    messageCache.set(id, {
        data: m,
        timestamp: Date.now()
    });
};

/**
 * Mengambil pesan yang tersimpan berdasarkan ID pesan.
 * @param {string} id
 * @returns {object|null}
 */
export const getCachedMessage = (id) => {
    if (!id) return null;
    const entry = messageCache.get(id);
    if (!entry) return null;

    if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
        messageCache.delete(id);
        return null;
    }
    return entry.data;
};

/**
 * Membersihkan seluruh cache pesan saat socket reset.
 */
export const clearMessageCache = () => {
    messageCache.clear();
};

const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of messageCache.entries()) {
        if (now - entry.timestamp > CACHE_TTL_MS) {
            messageCache.delete(id);
        }
    }
}, 15 * 60 * 1000);

if (cleanupTimer?.unref) {
    cleanupTimer.unref();
}
