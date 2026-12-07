/**
 * Media bridge between WhatsApp and the atendimento API.
 *
 * Two directions:
 *
 *   inbound  - the customer sends a photo/PDF/audio. Only this process can
 *              decrypt it: WhatsApp media is end-to-end encrypted and the
 *              session keys live here. We download it and hand the bytes to
 *              the API, keyed by the WhatsApp message id.
 *
 *   outbound - the attendant picks a file in the app. The API decrypts it
 *              and posts the raw bytes here; we send it through Baileys with
 *              the same anti-ban treatment as a text reply.
 *
 * The API never touches WhatsApp and this process never touches the
 * database. The `message_id` is the only thing they share, and it is what
 * lets the n8n workflow stay exactly as it is: it keeps writing the text
 * row, we attach the file to the same id.
 */

const axios = require('axios');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');

const API_URL = (process.env.ATENDIMENTO_API_URL || 'http://atendimento-api:5100').replace(/\/+$/, '');
const N8N_TOKEN = (process.env.N8N_TOKEN || '').trim();
const MAX_BYTES = (parseInt(process.env.MIDIA_MAX_MB || '25', 10) || 25) * 1024 * 1024;

// WhatsApp message field -> our type name. Same vocabulary the API and the
// app use, so nobody has to translate in the middle.
const TIPOS = {
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio',
    documentMessage: 'document',
    stickerMessage: 'sticker',
};

const EXTENSAO = {
    image: 'jpg', video: 'mp4', audio: 'ogg', sticker: 'webp', document: 'bin',
};

// Baileys expects a pino-like logger and calls .child() on it. Passing
// `console` throws, because console has no child().
const semLog = {
    level: 'silent',
    child: () => semLog,
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
};

/**
 * What kind of media is this, if any.
 * Returns null for plain text - the caller uses that to skip cheaply.
 */
function descrever(message) {
    if (!message) return null;
    // Unwrap the layers WhatsApp adds: view-once, ephemeral, "document with
    // caption". Without this, a photo sent as view-once looks like text.
    const inner = message.ephemeralMessage?.message
        || message.viewOnceMessage?.message
        || message.viewOnceMessageV2?.message
        || message.documentWithCaptionMessage?.message
        || message;

    for (const [campo, tipo] of Object.entries(TIPOS)) {
        const m = inner[campo];
        if (!m) continue;
        return {
            tipo,
            mime: m.mimetype || '',
            nome: m.fileName || `${tipo}-${Date.now()}.${EXTENSAO[tipo] || 'bin'}`,
            bytesEsperados: Number(m.fileLength || 0),
        };
    }
    return null;
}

/**
 * Download the incoming media and hand it to the API.
 *
 * Never throws: a failure here must not stop the conversation. The customer
 * still gets an answer, the message still reaches n8n; only the attachment
 * is missing, and the log says why.
 */
async function guardarRecebida(sock, msg, telefone, dispatcher) {
    const info = descrever(msg.message);
    if (!info) return null;

    const messageId = msg.key?.id;
    if (!messageId) {
        console.log('[Midia] message without id, skipping');
        return null;
    }
    if (!N8N_TOKEN) {
        console.log('[Midia] N8N_TOKEN empty - not storing media');
        return null;
    }

    // Refuse by the declared size BEFORE downloading. WhatsApp tells us how
    // big the file is; downloading 100 MB just to reject it would waste the
    // residential proxy's bandwidth, which is the scarce resource here.
    if (info.bytesEsperados && info.bytesEsperados > MAX_BYTES) {
        console.log(`[Midia] ${info.tipo} too large (${info.bytesEsperados} bytes), skipping`);
        return null;
    }

    try {
        // The dispatcher goes in the THIRD argument, nested under `options`.
        // Baileys threads it like this:
        //
        //   downloadMediaMessage(msg, type, opts, ctx)
        //     -> downloadContentFromMessage(download, mediaType, opts)
        //     -> downloadEncryptedContent(url, keys, { startByte, endByte, options })
        //     -> getHttpStream(url, { ...options, headers })
        //     -> fetch(url, { dispatcher: options.dispatcher })
        //
        // The fourth argument is only { logger, reuploadRequest }. Putting
        // the dispatcher there is silently ignored, and the download leaves
        // through the datacenter IP while the session uses the residential
        // one - two addresses for the same account, which is exactly the
        // signal the proxy exists to avoid.
        const buffer = await downloadMediaMessage(
            msg, 'buffer',
            dispatcher ? { options: { dispatcher } } : {},
            { logger: semLog, reuploadRequest: sock.updateMediaMessage },
        );

        if (!buffer || !buffer.length) {
            console.log('[Midia] empty download, skipping');
            return null;
        }
        if (buffer.length > MAX_BYTES) {
            console.log(`[Midia] downloaded ${buffer.length} bytes, over the limit`);
            return null;
        }

        // FormData and Blob are global from Node 18 on, so no multipart
        // library is needed here.
        const form = new FormData();
        form.append('whatsapp', telefone);
        form.append('message_id', messageId);
        form.append('tipo', info.tipo);
        form.append('nome', info.nome);
        form.append('mime', info.mime);
        form.append('arquivo', new Blob([buffer], { type: info.mime || 'application/octet-stream' }), info.nome);

        await axios.post(`${API_URL}/api/atendimento/interno/midia`, form, {
            headers: { 'X-N8N-Token': N8N_TOKEN },
            timeout: 120000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
        });

        console.log(`[Midia] stored ${info.tipo} from ${telefone} (${buffer.length} bytes)`);
        return { ...info, bytes: buffer.length, messageId };
    } catch (erro) {
        console.log(`[Midia] failed to store: ${erro.message}`);
        return null;
    }
}

/**
 * Mensagem que VOCE mandou pelo celular, fora do aplicativo.
 *
 * O WhatsApp entrega ao bot uma copia de tudo que a conta envia de outro
 * aparelho. Antes ela era descartada (fromMe), e a conversa no aplicativo
 * ficava sem metade do dialogo - e a foto, que so este processo consegue
 * decifrar, nao chegava nunca.
 *
 * Diferente da recebida, aqui ninguem grava a linha de texto: o n8n nao ve
 * mensagem propria. Entao vai tudo numa chamada so - texto e, se houver,
 * o arquivo - e a API cria a linha 'saida' e a midia juntas.
 *
 * Se o download falhar, a linha vai sem arquivo: melhor o atendente ver
 * "[Image]" no historico do que nao ver que respondeu.
 *
 * Nunca lanca.
 */
async function registrarEnviadaPeloCelular(sock, msg, telefone, texto, tipoMsg, dispatcher) {
    const messageId = msg.key?.id;
    if (!messageId || !N8N_TOKEN) return null;

    const info = descrever(msg.message);

    try {
        const form = new FormData();
        form.append('whatsapp', telefone);
        form.append('message_id', messageId);
        form.append('tipo', info ? info.tipo : (tipoMsg || 'conversation'));
        form.append('texto', texto || (info ? `[${info.tipo}]` : ''));

        if (info && !(info.bytesEsperados && info.bytesEsperados > MAX_BYTES)) {
            try {
                // Mesmo cuidado do guardarRecebida: o dispatcher vai no
                // terceiro argumento, em `options`, senao o download sai
                // pelo IP do datacenter.
                const buffer = await downloadMediaMessage(
                    msg, 'buffer',
                    dispatcher ? { options: { dispatcher } } : {},
                    { logger: semLog, reuploadRequest: sock.updateMediaMessage },
                );
                if (buffer && buffer.length && buffer.length <= MAX_BYTES) {
                    form.append('nome', info.nome);
                    form.append('mime', info.mime);
                    form.append('arquivo', new Blob([buffer], { type: info.mime || 'application/octet-stream' }), info.nome);
                }
            } catch (erro) {
                console.log(`[Midia] phone-sent ${info.tipo} download failed: ${erro.message}`);
            }
        }

        await axios.post(`${API_URL}/api/atendimento/interno/saida`, form, {
            headers: { 'X-N8N-Token': N8N_TOKEN },
            timeout: 120000,
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
        });
        return { tipo: info ? info.tipo : tipoMsg, messageId };
    } catch (erro) {
        console.log(`[Midia] failed to record phone-sent message: ${erro.message}`);
        return null;
    }
}

/**
 * Converte um audio qualquer para nota de voz do WhatsApp: Opus mono 48 kHz
 * dentro de OGG, sem metadados.
 *
 * Por que: o MediaRecorder do Android grava um OGG/Opus que toca no proprio
 * aparelho, mas o WhatsApp recusa - o cliente recebe a bolinha e o audio nao
 * abre, em Android e em iPhone. Reencodar com o libopus resolve, e de quebra
 * o .m4a dos aparelhos antigos passa a chegar como nota de voz tambem.
 *
 * Arquivo temporario em vez de pipe: o .m4a do Android guarda o indice no
 * FIM do arquivo, e o ffmpeg nao consegue ler isso de uma entrada sem seek.
 *
 * Devolve null em qualquer falha (inclusive ffmpeg ausente na imagem); quem
 * chama manda o original.
 */
async function converterAudio(buffer) {
    const os = require('os');
    const path = require('path');
    const fs = require('fs').promises;
    const { execFile } = require('child_process');

    const base = path.join(os.tmpdir(), `audio-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const entrada = `${base}.in`;
    const saida = `${base}.ogg`;
    try {
        await fs.writeFile(entrada, buffer);
        await new Promise((resolve, reject) => {
            execFile('ffmpeg', [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-i', entrada,
                '-vn', '-map_metadata', '-1',
                '-ac', '1', '-ar', '48000',
                '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip',
                '-avoid_negative_ts', 'make_zero',
                '-f', 'ogg', saida,
            ], { timeout: 60000 }, (erro, _out, stderr) => {
                if (erro) {
                    erro.message = erro.code === 'ENOENT'
                        ? 'ffmpeg not installed in the image'
                        : `${erro.message} ${String(stderr || '').slice(0, 200)}`;
                    return reject(erro);
                }
                resolve();
            });
        });
        const convertido = await fs.readFile(saida);
        if (!convertido.length) return null;
        console.log(`[Midia] audio converted ${buffer.length} -> ${convertido.length} bytes`);
        return convertido;
    } catch (erro) {
        console.log(`[Midia] audio conversion failed, sending original: ${erro.message}`);
        return null;
    } finally {
        fs.unlink(entrada).catch(() => {});
        fs.unlink(saida).catch(() => {});
    }
}

/**
 * Build the Baileys payload for an outgoing file.
 *
 * Audio goes as ptt (push to talk) only when it arrives as ogg/opus -
 * anything else shows up as a broken voice note on the customer's phone.
 */
function montarEnvio(tipo, buffer, nome, mime, legenda) {
    const caption = legenda || undefined;
    switch (tipo) {
        case 'image':
            return { image: buffer, caption, mimetype: mime || 'image/jpeg' };
        case 'video':
            return { video: buffer, caption, mimetype: mime || 'video/mp4' };
        case 'audio':
            return {
                audio: buffer,
                mimetype: mime || 'audio/ogg; codecs=opus',
                ptt: /ogg|opus/i.test(mime || ''),
            };
        case 'sticker':
            return { sticker: buffer };
        default:
            return {
                document: buffer,
                fileName: nome || 'arquivo',
                mimetype: mime || 'application/octet-stream',
                caption,
            };
    }
}

module.exports = { descrever, guardarRecebida, registrarEnviadaPeloCelular, converterAudio, montarEnvio, TIPOS, MAX_BYTES };
