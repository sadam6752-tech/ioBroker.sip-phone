'use strict';

const assert = require('node:assert/strict');
const g711 = require('../../build/lib/audio/g711');
const { parseWav, toPhone, decodeAudio, tone } = require('../../build/lib/audio/pcm');

/**
 * @param {Int16Array} samples - Samples
 * @param {number} rate - Rate
 * @returns {Buffer} 16-bit mono WAV
 */
function wav(samples, rate) {
    const data = Buffer.alloc(samples.length * 2);
    samples.forEach((s, i) => data.writeInt16LE(s, i * 2));
    const h = Buffer.alloc(44);
    h.write('RIFF', 0, 'latin1');
    h.writeUInt32LE(36 + data.length, 4);
    h.write('WAVEfmt ', 8, 'latin1');
    h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20);
    h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * 2, 28);
    h.writeUInt16LE(2, 32);
    h.writeUInt16LE(16, 34);
    h.write('data', 36, 'latin1');
    h.writeUInt32LE(data.length, 40);
    return Buffer.concat([h, data]);
}

describe('G.711', () => {
    it('encodes A-law like the reference (values checked in stage 0)', () => {
        assert.deepEqual(
            [0, -8, 1000, -1000, 32767, -32768].map(v => g711.linearToAlaw(v).toString(16)),
            ['d5', '55', 'fa', '7a', 'aa', '2a'],
        );
    });

    it('decodes what it encodes within the quantisation error', () => {
        for (const [enc, dec, limit] of [
            [g711.linearToAlaw, g711.alawToLinear, 0.13],
            [g711.linearToUlaw, g711.ulawToLinear, 0.07],
        ]) {
            for (let v = -32000; v < 32000; v += 97) {
                const back = dec(enc(v));
                assert.ok(Math.abs(back - v) / Math.max(64, Math.abs(v)) <= limit, `${v} → ${back}`);
            }
        }
        assert.equal(g711.linearToUlaw(0), 0xff);
    });
});

describe('PCM', () => {
    it('reads a 22.05 kHz WAV of Piper and resamples it to 16 kHz', async () => {
        const src = new Int16Array(22050); // one second
        for (let i = 0; i < src.length; i++) {
            src[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 22050) * 10000);
        }
        const parsed = parseWav(wav(src, 22050));
        assert.equal(parsed.rate, 22050);
        const out = await decodeAudio(wav(src, 22050));
        assert.equal(out.length, 16_000);
        const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        assert.ok(peak > 8000 && peak < 11000, `peak ${peak}`);
    });

    it('applies the gain', () => {
        const out = toPhone(new Float32Array([0.1, 0.1]), 16_000, 6);
        assert.ok(Math.abs(out[0] - 6538) < 20, String(out[0]));
    });

    it('makes a tone of the right length', () => {
        assert.equal(tone(440, 250).length, 4000);
    });

    it('refuses something that is not a WAV', () => {
        assert.throws(() => parseWav(Buffer.from('nope')), /not a WAV/);
    });

    it('decodes an MP3 with the ffmpeg that comes with the adapter', async function () {
        this.timeout(30_000);
        const ffmpeg = require('ffmpeg-static');
        const { execFileSync } = require('node:child_process');
        // 1 s of 440 Hz as MP3, made by the same ffmpeg
        const mp3 = execFileSync(ffmpeg, [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=440:duration=1',
            '-f',
            'mp3',
            'pipe:1',
        ]);
        const pcm = await decodeAudio(mp3, { ffmpeg });
        assert.ok(pcm.length > 15_000 && pcm.length < 18_000, `length ${pcm.length}`);
        assert.ok(Math.max(...pcm) > 1000);
    });
});

describe('audio files', () => {
    const http = require('node:http');
    const { readMedia, MAX_FILE } = require('../../build/lib/media');
    const host = big => ({
        sendTo: async () => null,
        readFile: async () => Buffer.alloc(big ? MAX_FILE + 1 : 10),
    });

    it('refuses base64 and data URLs over 20 MB without decoding them', async () => {
        const b64 = 'A'.repeat(Math.ceil(((MAX_FILE + 1) * 4) / 3) + 4);
        await assert.rejects(readMedia(host(false), b64), /larger than 20 MB/);
        await assert.rejects(readMedia(host(false), `data:audio/wav;base64,${b64}`), /larger than 20 MB/);
        assert.equal((await readMedia(host(false), `data:audio/wav;base64,${'AAAA'.repeat(10)}`)).length, 30);
    });

    it('refuses an iobfile over 20 MB', async () => {
        await assert.rejects(readMedia(host(true), 'iobfile://sip-phone.admin/a.mp3'), /larger than 20 MB/);
        assert.equal((await readMedia(host(false), 'iobfile://sip-phone.admin/a.mp3')).length, 10);
    });

    it('stops a download at 20 MB, with and without Content-Length', async () => {
        const server = http.createServer((req, res) => {
            if (req.url === '/small') {
                res.end(Buffer.alloc(100));
                return;
            }
            if (req.url === '/announced') {
                res.writeHead(200, { 'content-length': String(MAX_FILE + 1) });
                res.end(); // the length alone is refused
                return;
            }
            // chunked, no length: endless until the client stops
            res.writeHead(200);
            const chunk = Buffer.alloc(1024 * 1024);
            const write = () => {
                while (res.write(chunk)) {
                    /* fill the buffer */
                }
                res.once('drain', write);
            };
            res.on('close', () => res.removeAllListeners('drain'));
            write();
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        try {
            assert.equal((await readMedia(host(false), `${base}/small`)).length, 100);
            await assert.rejects(readMedia(host(false), `${base}/announced`), /larger than 20 MB/);
            await assert.rejects(readMedia(host(false), `${base}/endless`), /larger than 20 MB/);
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });
});
