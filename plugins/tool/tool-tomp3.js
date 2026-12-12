import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { downloadContentFromMessage } from 'baileys';

const execFileAsync = promisify(execFile);
const tmpDir = path.join(process.cwd(), 'tmp');
if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

async function downloadMediaBuffer(targetMsg, targetType) {
    if (!targetMsg || !targetType) return null;
    const inner = targetMsg[targetType] || targetMsg;
    let mediaType = targetType.replace('Message', '');
    if (mediaType === 'ptv') mediaType = 'video';
    if (mediaType === 'sticker') mediaType = 'image';

    const stream = await downloadContentFromMessage(inner, mediaType);
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function convertToMp3(inputBuffer, tempFiles) {
    const inputPath = path.join(tmpDir, `${randomUUID()}.bin`);
    const outputPath = path.join(tmpDir, `${randomUUID()}.mp3`);
    fs.writeFileSync(inputPath, inputBuffer);
    tempFiles.push(inputPath, outputPath);

    try {
        await execFileAsync('ffmpeg', [
            '-y',
            '-loglevel', 'error',
            '-err_detect', 'ignore_err',
            '-fflags', '+discardcorrupt',
            '-i', inputPath,
            '-vn',
            '-acodec', 'libmp3lame',
            '-b:a', '192k',
            '-ar', '44100',
            '-ac', '2',
            '-f', 'mp3',
            outputPath
        ]);
    } catch (err) {
        const stderr = err.stderr || err.message || '';
        if (/does not contain any stream|Output file #0 does not contain/i.test(stderr)) {
            throw new Error('NO_AUDIO_STREAM');
        }
        throw err;
    }

    return fs.readFileSync(outputPath);
}

export default {
    command: ['tomp3', 'toaudio', 'vn2mp3'],
    category: 'tool',
    isRegistered: true,
    limit: 1,
    description: 'Mengonversi video, voice note, audio lain, atau sticker audio menjadi file audio MP3.',
    async execute(sock, m, msgData) {
        const {
            remoteJid,
            isQuoted,
            messageType,
            quotedType,
            mime,
            quotedMime,
            msg,
            quotedMsg,
            fileName
        } = msgData;

        const tempFiles = [];

        try {
            let targetMsg = null;
            let targetType = '';
            let targetMime = '';

            if (isQuoted) {
                targetMsg = quotedMsg;
                targetType = quotedType;
                targetMime = quotedMime || '';
            } else {
                targetMsg = msg;
                targetType = messageType;
                targetMime = mime || '';
            }

            // Cek apakah pesan adalah sticker audio (stickerMessage yang punya audioMessage di dalamnya)
            const embeddedAudio = targetType === 'stickerMessage'
                ? (targetMsg?.stickerMessage?.audioMessage || targetMsg?.audioMessage)
                : null;

            const isVideo = /video/i.test(targetMime) || /videoMessage|ptvMessage/.test(targetType);
            const isAudio = /audio/i.test(targetMime) || targetType === 'audioMessage';
            const isMediaDoc = targetType === 'documentMessage' && /(video|audio)\//i.test(targetMime);

            if (!embeddedAudio && !isVideo && !isAudio && !isMediaDoc) {
                return msgData.reply(
                    `Kirim atau balas *video*, *voice note/audio*, atau *sticker audio* dengan perintah *.tomp3* yaa kak~ (˶˃ ᵕ ˂˶) ✨`
                );
            }

            await msgData.react('⏳');

            let sourceBuffer = null;
            if (embeddedAudio) {
                sourceBuffer = await downloadMediaBuffer(embeddedAudio, 'audioMessage');
            } else {
                sourceBuffer = await downloadMediaBuffer(targetMsg, targetType);
            }

            if (!sourceBuffer || !sourceBuffer.length) {
                throw new Error('Gagal mengunduh media dari WhatsApp.');
            }

            const mp3Buffer = await convertToMp3(sourceBuffer, tempFiles);
            const baseName = fileName
                ? path.parse(fileName).name.replace(/[^\w\s-]/g, '').trim() || 'audio'
                : 'audio';

            await sock.sendMessage(remoteJid, {
                audio: mp3Buffer,
                mimetype: 'audio/mpeg',
                ptt: false,
                fileName: `${baseName}.mp3`
            }, { quoted: m });

            await msgData.react('✅');
        } catch (error) {
            console.error('Error in tool-tomp3 plugin:', error);
            await msgData.react('❌');

            if (error.message === 'NO_AUDIO_STREAM') {
                return msgData.reply('Uwaaa gomenne kak~ (╥﹏╥) Video itu nggak ada track suaranya sama sekali nih!');
            }
            return msgData.reply(`Waaa gagal mengonversi ke MP3: ${error.message || 'Terjadi kesalahan'}.. (｡T ω T｡)`);
        } finally {
            for (const filePath of tempFiles) {
                if (filePath && fs.existsSync(filePath)) {
                    fs.unlink(filePath, () => {});
                }
            }
        }
    }
};
