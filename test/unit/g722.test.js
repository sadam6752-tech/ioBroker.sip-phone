'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const ffmpeg = require('ffmpeg-static');
const { G722Encoder, G722Decoder } = require('../../build/lib/audio/g722');
const { Down2, Up2, resample } = require('../../build/lib/audio/resample');

/** Two sines and some noise, like a voice with overtones above 4 kHz */
const signal = (n = 32_000) => {
    let seed = 1;
    return Int16Array.from({ length: n }, (_, i) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        const env = 0.5 + 0.5 * Math.sin((2 * Math.PI * 3 * i) / 16000);
        return Math.round(
            env *
                (7000 * Math.sin((2 * Math.PI * 500 * i) / 16000) + 3000 * Math.sin((2 * Math.PI * 5500 * i) / 16000)) +
                ((seed >> 16) % 200),
        );
    });
};
const bytes = pcm => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
const samples = buf => Int16Array.from({ length: buf.length >> 1 }, (_, i) => buf.readInt16LE(i * 2));
const run = (args, input) =>
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args, 'pipe:1'], { input, maxBuffer: 1e8 });
const sine = (hz, rate, n) => Int16Array.from({ length: n }, (_, i) => 10000 * Math.sin((2 * Math.PI * hz * i) / rate));
/** Amplitude of a sine, without its start and end */
const peak = pcm => Math.sqrt((pcm.slice(400, -400).reduce((m, v) => m + v * v, 0) / (pcm.length - 800)) * 2);

/** Signal to noise ratio in dB at the best delay */
const snr = (a, b) => {
    let best = -99;
    for (let lag = 0; lag < 40; lag++) {
        let s = 0;
        let n = 0;
        for (let i = 2000; i < a.length - 100; i++) {
            s += a[i] * a[i];
            n += (a[i] - b[i + lag]) ** 2;
        }
        best = Math.max(best, 10 * Math.log10(s / n));
    }
    return best;
};

describe('G.722', function () {
    this.timeout(30_000);

    it('decodes bit for bit like ffmpeg, also in frames of 20 ms', () => {
        const coded = run(['-f', 's16le', '-ar', '16000', '-ac', '1', '-i', 'pipe:0', '-f', 'g722'], bytes(signal()));
        const reference = samples(run(['-f', 'g722', '-i', 'pipe:0', '-f', 's16le'], coded));
        const decoder = new G722Decoder();
        const ours = [];
        for (let i = 0; i < coded.length; i += 160) {
            ours.push(...decoder.decode(coded.subarray(i, i + 160)));
        }
        assert.equal(ours.length, reference.length);
        assert.deepEqual(ours.slice(0, 32_000), [...reference.slice(0, 32_000)]);
    });

    it('encodes what ffmpeg understands, with the band above 4 kHz', () => {
        const pcm = signal();
        const encoder = new G722Encoder();
        const coded = Buffer.concat(
            Array.from({ length: pcm.length / 320 }, (_, i) => encoder.encode(pcm.subarray(i * 320, i * 320 + 320))),
        );
        assert.equal(coded.length, 16_000);
        const back = samples(run(['-f', 'g722', '-i', 'pipe:0', '-f', 's16le'], coded));
        const db = snr(pcm, back);
        assert.ok(db > 15, `${db} dB`);
    });

    it('survives full scale and silence', () => {
        const loud = Int16Array.from({ length: 3200 }, (_, i) => (i % 40 < 20 ? 32767 : -32768));
        const out = new G722Decoder().decode(new G722Encoder().encode(loud));
        assert.equal(out.length, 3200);
        const quiet = new G722Decoder().decode(new G722Encoder().encode(new Int16Array(3200)));
        assert.ok(peak(quiet) < 50);
    });
});

describe('sample rates', () => {
    const frames = (x, size, f) => Int16Array.from(Array.from({ length: x.length / size }, (_, i) => [...f(x.subarray(i * size, (i + 1) * size))]).flat()); // prettier-ignore

    it('keeps the phone band between 16 and 8 kHz and removes what would fold into it', () => {
        for (const hz of [300, 1000, 3000]) {
            const down = new Down2();
            const narrow = frames(sine(hz, 16000, 6400), 320, f => down.push(f));
            assert.equal(narrow.length, 3200);
            assert.ok(Math.abs(peak(narrow) - 10000) < 300, `${hz} Hz down ${peak(narrow)}`);
            const up = new Up2();
            const wide = frames(sine(hz, 8000, 3200), 160, f => up.push(f));
            assert.equal(wide.length, 6400);
            assert.ok(Math.abs(peak(wide) - 10000) < 300, `${hz} Hz up ${peak(wide)}`);
        }
        const d = new Down2();
        assert.ok(peak(frames(sine(5000, 16000, 6400), 320, f => d.push(f))) < 30);
    });

    it('resamples speech of 22.05, 24 and 48 kHz with its overtones', () => {
        for (const rate of [22050, 24000, 44100, 48000]) {
            for (const hz of [300, 3000, 6000]) {
                const src = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
                const out = resample(src, rate, 16000);
                assert.equal(out.length, 16000);
                const top = out.slice(400, -400).reduce((m, v) => Math.max(m, v), 0);
                assert.ok(Math.abs(top - 1) < 0.03, `${rate}: ${hz} Hz ${top}`);
            }
            const high = Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * 9500 * i) / rate));
            assert.ok(
                resample(high, rate, 16000)
                    .slice(400, -400)
                    .reduce((m, v) => Math.max(m, v), 0) < 0.02,
            );
        }
    });
});
