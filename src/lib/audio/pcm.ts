/*
 * Audio of the adapter: 16 kHz, mono, 16-bit, whatever the codec of the call is (G.722 carries it as it is, for G.711
 * the RTP stream converts it to 8 kHz). A WAV (TTS of voice.0, or a file) is read here; any other format goes through
 * ffmpeg.
 */

import { spawn } from 'node:child_process';
import { resample } from './resample';

/** Samples per second of all audio in the adapter */
export const RATE = 16000;

/**
 * Reads a PCM WAV file (8/16/24/32-bit integer or 32/64-bit float, any rate, any channels) as mono -1…1.
 */
export function parseWav(buf: Buffer): { samples: Float32Array; rate: number } {
    if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
        throw new Error('not a WAV file');
    }
    let pos = 12;
    let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
    let data: Buffer | null = null;
    while (pos + 8 <= buf.length) {
        const id = buf.toString('latin1', pos, pos + 4);
        let size = buf.readUInt32LE(pos + 4);
        const start = pos + 8;
        if (start + size > buf.length || size === 0xffffffff) {
            size = buf.length - start; // streamed WAV without a final size
        }
        if (id === 'fmt ') {
            fmt = {
                format: buf.readUInt16LE(start),
                channels: buf.readUInt16LE(start + 2),
                rate: buf.readUInt32LE(start + 4),
                bits: buf.readUInt16LE(start + 14),
            };
            if (fmt.format === 0xfffe && size >= 26) {
                fmt.format = buf.readUInt16LE(start + 24); // WAVE_FORMAT_EXTENSIBLE: the sub format
            }
        } else if (id === 'data') {
            data = buf.subarray(start, start + size);
        }
        pos = start + size + (size & 1);
    }
    if (!fmt || !data) {
        throw new Error('WAV without fmt or data chunk');
    }
    const { format, channels, rate, bits } = fmt;
    if (!channels || !rate || ![1, 3].includes(format)) {
        throw new Error(`unsupported WAV format ${format}`);
    }
    const bytes = bits / 8;
    const frames = Math.floor(data.length / (bytes * channels));
    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
            const o = (i * channels + c) * bytes;
            let v: number;
            if (format === 3) {
                v = bits === 64 ? data.readDoubleLE(o) : data.readFloatLE(o);
            } else if (bits === 8) {
                v = (data[o] - 128) / 128;
            } else if (bits === 16) {
                v = data.readInt16LE(o) / 32768;
            } else if (bits === 24) {
                v = data.readIntLE(o, 3) / 8388608;
            } else if (bits === 32) {
                v = data.readInt32LE(o) / 2147483648;
            } else {
                throw new Error(`unsupported WAV sample size ${bits}`);
            }
            sum += v;
        }
        out[i] = sum / channels;
    }
    return { samples: out, rate };
}

/**
 * Converts mono samples -1…1 to 16 kHz 16-bit samples, with a gain in dB.
 */
export function toPhone(samples: Float32Array, rate: number, gainDb = 0): Int16Array {
    const src = resample(samples, rate, RATE);
    const out = new Int16Array(src.length);
    const gain = Math.pow(10, gainDb / 20);
    for (let i = 0; i < out.length; i++) {
        out[i] = Math.max(-32768, Math.min(32767, Math.round(src[i] * gain * 32767)));
    }
    return out;
}

/**
 * Decodes any audio file with ffmpeg to 16 kHz mono.
 */
export function decodeWithFfmpeg(input: Buffer, ffmpeg: string, timeoutMs = 30_000): Promise<Int16Array> {
    return new Promise((resolve, reject) => {
        const args = [
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            'pipe:0',
            '-f',
            's16le',
            '-ac',
            '1',
            '-ar',
            String(RATE),
            'pipe:1',
        ];
        const p = spawn(ffmpeg || 'ffmpeg', args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: timeoutMs,
            killSignal: 'SIGKILL',
        });
        const parts: Buffer[] = [];
        let err = '';
        let size = 0;
        p.stdout.on('data', (d: Buffer) => {
            parts.push(d);
            size += d.length;
            if (size > 40 * 1024 * 1024) {
                p.kill('SIGKILL'); // about 20 minutes: no phone message is that long
            }
        });
        p.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-500)));
        p.on('error', e => {
            reject(new Error(`ffmpeg could not be started (${e.message}); set its path in the settings`));
        });
        p.on('close', code => {
            if (code !== 0) {
                reject(new Error(`ffmpeg failed (${code}): ${err.trim()}`));
                return;
            }
            const buf = Buffer.concat(parts);
            const out = new Int16Array(Math.floor(buf.length / 2));
            for (let i = 0; i < out.length; i++) {
                out[i] = buf.readInt16LE(i * 2);
            }
            resolve(out);
        });
        p.stdin.on('error', () => undefined);
        p.stdin.end(input);
    });
}

/**
 * 16 kHz samples to an MP3 file with ffmpeg (messages of the answering machine for a messenger).
 */
export function encodeMp3WithFfmpeg(pcm: Int16Array, ffmpeg: string, timeoutMs = 60_000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const args = [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            's16le',
            '-ar',
            String(RATE),
            '-ac',
            '1',
            '-i',
            'pipe:0',
            '-f',
            'mp3',
            '-b:a',
            '32k',
            'pipe:1',
        ];
        const p = spawn(ffmpeg || 'ffmpeg', args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            timeout: timeoutMs,
            killSignal: 'SIGKILL',
        });
        const parts: Buffer[] = [];
        let err = '';
        p.stdout.on('data', (d: Buffer) => parts.push(d));
        p.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-500)));
        p.on('error', e => reject(new Error(`ffmpeg could not be started (${e.message})`)));
        p.on('close', code => {
            if (code !== 0) {
                reject(new Error(`ffmpeg failed (${code}): ${err.trim()}`));
                return;
            }
            resolve(Buffer.concat(parts));
        });
        p.stdin.on('error', () => undefined);
        const bytes = Buffer.alloc(pcm.length * 2);
        for (let i = 0; i < pcm.length; i++) {
            bytes.writeInt16LE(pcm[i], i * 2);
        }
        p.stdin.end(bytes);
    });
}

/**
 * Any audio to 16 kHz: WAV directly, the rest with ffmpeg.
 */
export async function decodeAudio(buf: Buffer, opts: { ffmpeg?: string; gainDb?: number } = {}): Promise<Int16Array> {
    if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF') {
        try {
            const { samples, rate } = parseWav(buf);
            return toPhone(samples, rate, opts.gainDb || 0);
        } catch {
            // a compressed WAV: ffmpeg below
        }
    }
    const pcm = await decodeWithFfmpeg(buf, opts.ffmpeg || 'ffmpeg');
    if (opts.gainDb) {
        const g = Math.pow(10, opts.gainDb / 20);
        for (let i = 0; i < pcm.length; i++) {
            pcm[i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * g)));
        }
    }
    return pcm;
}

/**
 * Silence of the given length.
 */
export function silence(ms: number): Int16Array {
    return new Int16Array(Math.round((ms * RATE) / 1000));
}

/**
 * A sine tone, for the test call and the confirmation signal.
 */
export function tone(hz: number, ms: number, level = 0.3): Int16Array {
    const out = silence(ms);
    for (let i = 0; i < out.length; i++) {
        out[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / RATE) * level * 32767);
    }
    return out;
}

/**
 * Joins pieces of audio.
 */
export function concat(...parts: Int16Array[]): Int16Array {
    const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
        out.set(p, o);
        o += p.length;
    }
    return out;
}
