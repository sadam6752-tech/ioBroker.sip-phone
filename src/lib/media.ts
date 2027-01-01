/*
 * What is said in a call: text through the TTS of ioBroker.voice (Piper, local; answer = base64 WAV) or of
 * ioBroker.sayit (speech.synthesize; answer = base64 MP3 in `data`), or an audio file given as http(s) URL,
 * iobfile://<adapter>.<n>/<path>, data URL or base64. Paths on the host disk are not accepted (rule 7 of the shared
 * command catalog).
 */

import { decodeAudio } from './audio/pcm';

/** Largest audio file of any source */
export const MAX_FILE = 20 * 1024 * 1024;

/** The adapter functions media needs */
export interface MediaHost {
    /** sendTo with a timeout */
    sendTo(instance: string, command: string, message: unknown, opts?: { timeout: number }): Promise<unknown>;
    /** File API */
    readFile(id: string, file: string): Promise<Buffer | string>;
}

/**
 * Speech from text as 16 kHz samples.
 */
export async function synthesize(
    host: MediaHost,
    o: { instance: string; voice?: string; language?: string; text: string; gainDb?: number; ffmpeg?: string },
): Promise<Int16Array> {
    const text = String(o.text || '').trim();
    if (!text) {
        throw new Error('no text');
    }
    if (text.length > 1000) {
        throw new Error('the text is longer than 1000 characters');
    }
    const msg: { text: string; format: string; voice?: string; language?: string } = { text, format: 'wav' };
    if (o.voice) {
        msg.voice = o.voice;
    } else if (o.language) {
        // ioBroker.sayit picks a voice of this language
        msg.language = o.language;
    }
    const res = (await host.sendTo(o.instance, 'synthesize', msg, { timeout: 60_000 })) as
        { audio?: string; data?: string; error?: string } | null | undefined;
    // ioBroker.voice answers with `audio`, ioBroker.sayit with `data`
    const audio = res?.audio || res?.data;
    if (!res || res.error || !audio) {
        throw new Error(`TTS of ${o.instance} failed: ${res?.error || 'no answer (is the instance running?)'}`);
    }
    return decodeAudio(fromBase64(audio), { gainDb: o.gainDb, ffmpeg: o.ffmpeg });
}

/** Error for a file over MAX_FILE */
function tooLarge(): Error {
    return new Error('the file is larger than 20 MB');
}

/** Bytes of a base64 text, without decoding it */
function base64Bytes(b64: string): number {
    return Math.floor((b64.replace(/\s/g, '').length * 3) / 4);
}

/** Decodes base64 when it is not larger than MAX_FILE */
function fromBase64(b64: string): Buffer {
    if (base64Bytes(b64) > MAX_FILE) {
        throw tooLarge();
    }
    return Buffer.from(b64, 'base64');
}

/**
 * Downloads a file, stopping at MAX_FILE (a Content-Length above it is refused before the download).
 */
async function download(url: string): Promise<Buffer> {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
        throw new Error(`${url}: HTTP ${res.status}`);
    }
    if (Number(res.headers.get('content-length') || 0) > MAX_FILE) {
        await res.body?.cancel().catch(() => undefined);
        throw tooLarge();
    }
    if (!res.body) {
        return Buffer.alloc(0);
    }
    const reader = res.body.getReader();
    const parts: Buffer[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        size += value.length;
        if (size > MAX_FILE) {
            await reader.cancel().catch(() => undefined);
            throw tooLarge();
        }
        parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
}

/**
 * Reads an audio file: URL, iobfile://, data URL or base64. Every source is limited to 20 MB.
 */
export async function readMedia(host: MediaHost, file: string): Promise<Buffer> {
    const f = String(file || '').trim();
    if (/^https?:\/\//i.test(f)) {
        return download(f);
    }
    const iob = /^iobfile:\/\/([^/]+)\/(.+)$/i.exec(f);
    if (iob) {
        const data = await host.readFile(iob[1], iob[2]);
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length > MAX_FILE) {
            throw tooLarge();
        }
        return buf;
    }
    const dataUrl = /^data:[^;,]*;base64,(.*)$/is.exec(f);
    if (dataUrl) {
        return fromBase64(dataUrl[1]);
    }
    if (f.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(f)) {
        return fromBase64(f);
    }
    throw new Error('file must be an http(s) URL, iobfile://<instance>/<path>, a data URL or base64');
}

/**
 * Audio from a file as 16 kHz samples.
 */
export async function loadFile(
    host: MediaHost,
    o: { file: string; gainDb?: number; ffmpeg?: string },
): Promise<Int16Array> {
    return decodeAudio(await readMedia(host, o.file), { gainDb: o.gainDb, ffmpeg: o.ffmpeg });
}
