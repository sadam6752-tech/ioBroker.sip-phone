'use strict';

const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { DtmfDetector, KeyFilter } = require('../../build/lib/audio/dtmf');
const { concat } = require('../../build/lib/audio/pcm');
const g711 = require('../../build/lib/audio/g711');
const { G722Decoder, G722Encoder } = require('../../build/lib/audio/g722');
const { Down2, Up2 } = require('../../build/lib/audio/resample');
const { RtpSession } = require('../../build/lib/rtp');
const { SrtpContext, newKeySalt } = require('../../build/lib/srtp');
const { askPin } = require('../../build/lib/pin');
const { Phone } = require('../../build/lib/phone');
const { startRegistrar } = require('../helpers/mock-registrar');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Silence at 8 kHz, as the tones are looked for */
const silence = ms => new Int16Array(ms * 8);
const ROWS = ['123', '456', '789', '*0#'];

/** The tone of a key */
function key(k, ms = 100, level = 5000, highLevel = level) {
    const row = ROWS.findIndex(r => r.includes(k));
    const low = [697, 770, 852, 941][row];
    const high = [1209, 1336, 1477][ROWS[row].indexOf(k)];
    return Int16Array.from({ length: ms * 8 }, (_, i) =>
        Math.round(
            level * Math.sin((2 * Math.PI * low * i) / 8000) + highLevel * Math.sin((2 * Math.PI * high * i) / 8000),
        ),
    );
}

/** The same numbers in every run */
function random(seed = 1) {
    let r = seed;
    return () => (r = (r * 16807) % 2147483647) / 2147483647;
}

function noise(ms, level) {
    const rnd = random();
    return Int16Array.from({ length: ms * 8 }, () => Math.round((rnd() * 2 - 1) * level));
}

const mix = (a, b) => a.map((v, i) => v + (b[i] || 0));
const keysOf = pcm => new DtmfDetector().push(pcm).join('');

/**
 * The tone of a key as a FRITZ!Box sends it from a mobile phone on a G.722 line: 90 ms, the level falls from about 8000
 * to 2400, the low tone is at first much stronger, and a part of the energy lies beside the two tones.
 */
function mobileKey(k, { twist = 17, beside = 0.18 } = {}) {
    const row = ROWS.findIndex(r => r.includes(k));
    const low = [697, 770, 852, 941][row];
    const high = [1209, 1336, 1477][ROWS[row].indexOf(k)];
    return Int16Array.from({ length: 720 }, (_, i) => {
        const part = i / 720;
        const level = 8000 * (2400 / 8000) ** part * Math.SQRT2;
        const highLevel = 10 ** (-(twist + (4 - twist) * Math.min(1, part * 1.5)) / 20);
        const wave = hz => Math.sin((2 * Math.PI * hz * i) / 8000);
        const other = Math.sqrt(beside / (1 - beside) / 2) * (wave(560) + wave(1060));
        return Math.round((level * (wave(low) + highLevel * wave(high) + other)) / Math.sqrt(1 + highLevel ** 2));
    });
}

/** 8 kHz samples after a G.722 line */
function overG722(pcm) {
    const [up, down, encoder, decoder] = [new Up2(), new Down2(), new G722Encoder(), new G722Decoder()];
    const out = new Int16Array(pcm.length - (pcm.length % 160));
    for (let i = 0; i < out.length; i += 160) {
        out.set(down.push(decoder.decode(encoder.encode(up.push(pcm.subarray(i, i + 160))))), i);
    }
    return out;
}

/** Keys with a pause after each */
const typed = (text, pause = 200, ms = 100) =>
    concat(silence(200), ...[...text].flatMap(k => [key(k, ms), silence(pause)]));

describe('DTMF tones in the audio', () => {
    for (const codec of ['PCMA', 'PCMU']) {
        it(`recognizes every key in ${codec}`, () => {
            const pcm = g711.decode(g711.encode(typed('1234567890*#'), codec), codec);
            assert.equal(keysOf(pcm), '1234567890*#');
        });
    }

    it('counts the same key twice only after a pause', () => {
        assert.equal(keysOf(typed('11', 80)), '11');
        assert.equal(keysOf(typed('1', 200, 3000)), '1');
    });

    it('recognizes short, quiet, uneven and noisy tones wherever the frame starts', () => {
        for (let shift = 0; shift < 160; shift += 20) {
            const at = pcm => keysOf(concat(new Int16Array(shift), pcm, silence(100)));
            assert.equal(at(key('5', 65)), '5');
            assert.equal(at(key('5', 100, 500)), '5');
            assert.equal(at(key('5', 100, 2500, 5000)), '5');
            assert.equal(at(mix(key('5'), noise(100, 2000))), '5');
        }
    });

    it('recognizes the fading, uneven tones of a mobile phone on a G.722 line', () => {
        const all = '1234567890*#';
        for (const twist of [15, 17, 19]) {
            const pcm = concat(silence(200), ...[...all].flatMap(k => [mobileKey(k, { twist }), silence(200)]));
            for (let shift = 0; shift < 160; shift += 16) {
                const line = concat(new Int16Array(shift), pcm);
                assert.equal(keysOf(overG722(line)), all, `G.722, ${twist} dB, ${shift} samples later`);
                assert.equal(keysOf(g711.decode(g711.encode(line, 'PCMA'), 'PCMA')), all, `PCMA, ${twist} dB`);
            }
        }
    });

    it('recognizes a low tone that stays much stronger, and a clear tone of 45 ms', () => {
        const tone = (low, high, samples) =>
            Int16Array.from({ length: samples }, (_, i) => {
                const wave = (hz, amp) => amp * Math.sin((2 * Math.PI * hz * i) / 8000);
                return Math.round(wave(770, low) + wave(1336, high));
            });
        for (let shift = 0; shift < 160; shift += 8) {
            const at = pcm => keysOf(concat(new Int16Array(800 + shift), pcm, silence(200)));
            assert.equal(at(tone(8000, 8000 / 10 ** (17 / 20), 720)), '5', `17 dB, ${shift} samples later`);
            assert.equal(at(tone(5000, 5000, 360)), '5', `45 ms, ${shift} samples later`);
        }
    });

    it('lost packets of 60 ms separate the same key, 40 ms do not', () => {
        const count = lost => {
            const detector = new DtmfDetector();
            const first = detector.push(mobileKey('7', { twist: 0, beside: 0 }).subarray(0, 640));
            detector.skip(lost);
            return [...first, ...detector.push(mobileKey('7', { twist: 0, beside: 0 }).subarray(0, 640))].join('');
        };
        assert.equal(count(480), '77');
        assert.equal(count(320), '7');
    });

    it('does not take a tone that is both short and unclear', () => {
        assert.equal(keysOf(concat(silence(100), mobileKey('5', { beside: 0.22 }).subarray(0, 320), silence(100))), '');
    });

    it('takes any packet size', () => {
        const pcm = typed('42');
        for (const size of [80, 160, 240, 333]) {
            const d = new DtmfDetector();
            let got = '';
            for (let i = 0; i < pcm.length; i += size) {
                got += d.push(pcm.subarray(i, i + size)).join('');
            }
            assert.equal(got, '42', `${size} samples`);
        }
    });

    it('a short dropout inside a tone does not repeat the key', () => {
        assert.equal(keysOf(concat(silence(100), key('7', 60), silence(40), key('7', 60), silence(100))), '7');
    });

    it('hears no key in noise, single tones and clicks', () => {
        assert.equal(keysOf(noise(20_000, 8000)), '');
        const sine = hz => Int16Array.from({ length: 4000 }, (_, i) => 6000 * Math.sin((2 * Math.PI * hz * i) / 8000));
        for (const hz of [440, 697, 770, 941, 1209, 1336, 1477]) {
            assert.equal(keysOf(sine(hz)), '', `${hz} Hz`);
        }
        const click = new Int16Array(1600);
        click[500] = 30_000;
        assert.equal(keysOf(click), '');
    });

    it('hardly ever hears a key in held vowels', function () {
        this.timeout(20_000);
        // harmonics of a gliding pitch, stronger near two formants, which also cross the key frequencies: harder than
        // speech, where no vowel is that pure and lasts that long
        const rnd = random(7);
        let hits = 0;
        for (let n = 0; n < 300; n++) {
            const [f0, f1, f2] = [90 + rnd() * 200, 600 + rnd() * 400, 1100 + rnd() * 500];
            const glide = (rnd() - 0.5) * 60;
            const vowel = Int16Array.from({ length: 1600 }, (_, i) => {
                let v = 0;
                for (let h = 1; h * f0 < 3400; h++) {
                    const f = h * f0;
                    const gain = 0.1 + Math.exp(-(((f - f1) / 90) ** 2)) + Math.exp(-(((f - f2) / 120) ** 2));
                    v += gain * Math.sin((2 * Math.PI * h * (f0 * i + (glide * i * i) / 3200)) / 8000);
                }
                return 3000 * v;
            });
            hits += keysOf(vowel) ? 1 : 0;
        }
        assert.ok(hits <= 3, `${hits} of 300`);
    });
});

describe('Keys from two sources', () => {
    /**
     * @param {Array<[string, 'info' | 'tone', number, number?]>} list - key, source, time (of a tone: its beginning)
     *   and for a tone how long it is (default 80 ms)
     */
    const count = list => {
        const f = new KeyFilter();
        const steps = list.flatMap(([k, source, at, ms = 80]) =>
            source === 'info'
                ? [{ at, run: () => (f.signal(k, at) ? k : '') }]
                : [
                      { at: at + 20, run: () => (f.tone(k, at, at + 20) ? k : '') },
                      // a packet every 20 ms
                      ...Array.from({ length: ms / 20 - 1 }, (_, i) => at + 40 + i * 20).map(t => ({
                          at: t,
                          run: () => (f.toneOn(k, t), ''),
                      })),
                  ],
        );
        return steps
            .sort((a, b) => a.at - b.at)
            .map(s => s.run())
            .join('');
    };

    it('SIP INFO before the tone', () => {
        assert.equal(count([['1', 'info', 0], ['1', 'tone', 7], ['2', 'tone', 300]]), '12'); // prettier-ignore
        assert.equal(count([['1', 'info', 0], ['1', 'tone', 240]]), '1'); // prettier-ignore
        assert.equal(count([['1', 'info', 0], ['1', 'tone', 260]]), '11', 'too far away: two keys'); // prettier-ignore
    });

    it('SIP INFO after the tone', () => {
        assert.equal(count([['1', 'tone', 0], ['1', 'info', 10], ['2', 'tone', 300]]), '12'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['1', 'info', 320]]), '1'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['1', 'info', 340]]), '11', 'too far away: two keys'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['2', 'tone', 150], ['1', 'info', 200], ['2', 'info', 300]]), '12'); // prettier-ignore
    });

    it('an old tone does not go on when the same key is pressed later as an event', () => {
        const f = new KeyFilter();
        assert.equal(f.tone('1', 0, 20), true);
        f.toneOn('1', 5000);
        assert.equal(f.signal('1', 5100), true);
        assert.equal(f.tone('2', 6000, 6020), true);
        f.toneOn('3', 6200);
        assert.equal(f.signal('2', 6300), true, 'another key does not make the tone longer');
    });

    it('a fast 11 only as tones or only as SIP INFO', () => {
        assert.equal(count([['1', 'tone', 0], ['1', 'tone', 150]]), '11'); // prettier-ignore
        assert.equal(count([['1', 'info', 0], ['1', 'info', 150]]), '11'); // prettier-ignore
    });

    it('a fast 11 with SIP INFO and tones', () => {
        assert.equal(count([['1', 'info', 0], ['1', 'tone', 7], ['1', 'info', 150], ['1', 'tone', 157]]), '11'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['1', 'info', 10], ['1', 'tone', 150], ['1', 'info', 160]]), '11'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['1', 'tone', 150], ['1', 'info', 200], ['1', 'info', 260]]), '11'); // prettier-ignore
        // a mobile phone: only the first key comes as SIP INFO too
        assert.equal(count([['1', 'tone', 0], ['1', 'info', 10], ['1', 'tone', 150]]), '11'); // prettier-ignore
    });

    it('a long key press: the signal comes at the beginning or when it is released', () => {
        assert.equal(count([['1', 'info', 0], ['1', 'tone', 7, 3000]]), '1'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0, 3000], ['1', 'info', 3200]]), '1'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0, 3000], ['1', 'info', 3300]]), '11'); // prettier-ignore
    });
});

/** RTP packets of 20 ms */
function packets(pcm, codec = 'PCMA', first = { seq: 1, ts: 1000 }) {
    const out = [];
    for (let i = 0; i + 160 <= pcm.length; i += 160) {
        const head = Buffer.alloc(12);
        head[0] = 0x80;
        head[1] = codec === 'PCMU' ? 0 : 8;
        head.writeUInt16BE((first.seq + i / 160) & 0xffff, 2);
        head.writeUInt32BE((first.ts + i) >>> 0, 4);
        head.writeUInt32BE(99, 8);
        out.push(Buffer.concat([head, g711.encode(pcm.subarray(i, i + 160), codec)]));
    }
    return out;
}

/** The three end packets of an RFC 4733 event */
function event(code, ts) {
    const head = packets(silence(20), 'PCMA', { seq: 500, ts })[0].subarray(0, 12);
    head[1] = 101;
    return [1, 2, 3].map(() => Buffer.concat([head, Buffer.from([code, 0x8a, 0x03, 0x20])]));
}

describe('DTMF tones in an RTP stream', () => {
    let rtp;
    let sock;
    let got;

    async function start(dtmfTones) {
        sock = dgram.createSocket('udp4');
        await new Promise(r => sock.bind(0, '127.0.0.1', r));
        rtp = new RtpSession({ localIp: '127.0.0.1', portMin: 41200, portMax: 41219, dtmfTones, timers, log });
        rtp.localEventPt = 101;
        got = '';
        rtp.on('tone', k => (got += k));
        rtp.on('dtmf', k => (got += `(${k})`));
        await rtp.open();
        rtp.start('127.0.0.1', sock.address().port, { name: 'PCMA', pt: 8 }, 101);
    }
    async function send(list) {
        for (const p of list) {
            await new Promise(r => sock.send(p, rtp.port, '127.0.0.1', r));
        }
        await sleep(50);
    }
    afterEach(() => {
        rtp.close();
        sock.close();
    });

    it('A-law and µ-law, without a listener for the audio', async () => {
        await start(true);
        await send(packets(typed('12')));
        await send(packets(typed('34'), 'PCMU', { seq: 200, ts: 50_000 }));
        assert.equal(got, '1234');
    });

    it('G.722', async () => {
        await start(true);
        const up = new Up2();
        const encoder = new G722Encoder();
        let samples = 0;
        rtp.on('audio', pcm => (samples += pcm.length));
        const list = packets(typed('1234567890*#')).map(p => {
            const wide = up.push(g711.decode(p.subarray(12), 'PCMA'));
            const packet = Buffer.concat([p.subarray(0, 12), encoder.encode(wide)]);
            packet[1] = 9;
            return packet;
        });
        await send(list);
        assert.equal(got, '1234567890*#');
        assert.equal(samples, list.length * 320, '16 kHz');
    });

    it('SRTP', async () => {
        await start(true);
        const crypto = { tag: 1, suite: 'AES_CM_128_HMAC_SHA1_80', keySalt: newKeySalt() };
        rtp.srtpRx = new SrtpContext(crypto);
        const tx = new SrtpContext(crypto);
        await send(packets(typed('12')).map(p => tx.protect(p)));
        assert.equal(got, '12');
    });

    it('reports a held key once, with the time its tone began', async () => {
        await start(true);
        const begin = [];
        const arrived = []; // one time per packet, taken right after the tones were looked for in it
        let last = 0;
        rtp.on('tone', (k, since) => begin.push(since));
        rtp.on('tone-on', () => (last = arrived.length));
        rtp.on('audio', () => arrived.push(Date.now()));
        const [before, held] = [packets(silence(200)), packets(concat(key('1', 600), silence(200)), 'PCMA', { seq: 11, ts: 2600 })]; // prettier-ignore
        for (const p of before) {
            await send([p]);
        }
        for (const p of held) {
            sock.send(p, rtp.port, '127.0.0.1');
            await sleep(20);
        }
        assert.equal(got, '1');
        assert.equal(arrived.length, 50);
        assert.ok(begin[0] >= arrived[9] && begin[0] <= arrived[10], 'began with the first packet of the tone');
        assert.equal(last, 39, 'ends with the last packet of the tone, not with the pause after it');
    });

    it('a pause without packets separates the same key, late packets do not', async () => {
        await start(true);
        const one = packets(key('1'));
        await send([...one, ...packets(key('1'), 'PCMA', { seq: 20, ts: 1000 + 800 + 1600 })]);
        assert.equal(got, '11');
        const two = packets(key('2', 160), 'PCMA', { seq: 40, ts: 9000 });
        await send([...two.slice(0, 4), two[1], ...two.slice(4)]);
        assert.equal(got, '112');
    });

    it('lost packets inside a tone do not repeat the key', async () => {
        await start(true);
        const one = packets(key('1', 200));
        await send([...one.slice(0, 4), ...one.slice(6)]);
        assert.equal(got, '1');
    });

    it('a running event tells which key is held', async () => {
        await start(true);
        const held = [];
        rtp.on('tone-on', k => held.push(k));
        const running = event(1, 9000)[0];
        running[13] = 10; // not the end yet
        await send([running, running, running]);
        assert.deepEqual(held, ['1', '1', '1']);
        assert.equal(got, '');
    });

    it('goes on after the remote starts again with another timestamp', async () => {
        await start(true);
        await send(packets(typed('1'), 'PCMA', { seq: 1, ts: 900_000 }));
        await send(packets(typed('2'), 'PCMA', { seq: 1, ts: 1000 }));
        assert.equal(got, '12');
    });

    it('events and tones in one call', async () => {
        await start(true);
        await send([...event(1, 9000), ...packets(typed('23'), 'PCMA', { seq: 510, ts: 9800 })]);
        assert.equal(got, '(1)23');
    });

    it('switched off: no tones, the audio still arrives', async () => {
        await start(false);
        let samples = 0;
        rtp.on('audio', pcm => (samples += pcm.length));
        await send(packets(typed('12')));
        assert.equal(got, '');
        assert.ok(samples > 0);
    });
});

describe('DTMF tones in a call against a mock FRITZ!Box', function () {
    this.timeout(20_000);
    let reg;
    let phone;
    let call;
    let heard;
    let lines;
    let sentTs;

    async function connect(dtmfTones = true) {
        lines = [];
        heard = '';
        sentTs = 1000;
        reg = await startRegistrar({ user: 'iobroker', password: 'secret', callee: () => ({}) });
        phone = new Phone({
            config: {
                registrar: '127.0.0.1',
                registrarPort: reg.port,
                username: 'iobroker',
                password: 'secret',
                displayName: 'ioBroker',
                localAddress: '127.0.0.1',
                sipPort: 0,
                rtpPortMin: 41220,
                rtpPortMax: 41239,
                expires: 300,
                nat: 'auto',
                codecs: ['PCMA', 'PCMU'],
                dtmfMode: 'info',
                dtmfTones,
                allowList: '**6*',
                ringSec: 30,
                maxCallSec: 120,
                callsPerHour: 20,
                incomingRules: [{ number: '**611', action: 'agent', language: 'de' }],
                incomingDefault: 'ignore',
            },
            timers,
            log: { ...log, debug: m => lines.push(m) },
            audio: { load: async () => silence(100) },
            version: '0.0.0',
            talk: async c => {
                call = c;
                c.on('dtmf', d => (heard += d));
                await c.ended;
            },
        });
        const registered = new Promise(r => phone.on('registered', r));
        await phone.start();
        await Promise.race([registered, sleep(3000)]);
        call = null;
        const incoming = reg.callPhone();
        for (let i = 0; i < 200 && !(call && reg.state.rtpFrom); i++) {
            await sleep(20);
        }
        assert.ok(call, 'connected');
        return incoming;
    }
    /** Presses a key that arrives as a tone */
    async function tone(k) {
        const pcm = concat(key(k), silence(60));
        for (const p of packets(pcm, 'PCMA', { seq: sentTs / 160, ts: sentTs })) {
            reg.sendRtp(p);
        }
        sentTs += pcm.length;
        await sleep(60);
    }
    afterEach(async () => {
        await call?.hangup();
        await phone.stop();
        reg.close();
    });

    it('the first key as SIP INFO and tone, the others only as tones', async () => {
        const incoming = await connect();
        reg.keyCall(incoming, '1');
        for (let i = 0; i < 100 && !heard; i++) {
            await sleep(5);
        }
        for (const k of '1123') {
            await tone(k);
        }
        assert.equal(heard, '1123');
        assert.equal(call.dtmf, '1123');
    });

    it('the tone before the SIP INFO', async () => {
        const incoming = await connect();
        await tone('1');
        reg.keyCall(incoming, '1');
        await sleep(100);
        await tone('2');
        assert.equal(heard, '12');
    });

    it('a held key whose SIP INFO comes when it is released counts once', async () => {
        const incoming = await connect();
        for (const p of packets(key('1', 700))) {
            reg.sendRtp(p);
            await sleep(20);
        }
        reg.keyCall(incoming, '1');
        await sleep(100);
        assert.equal(heard, '1');
    });

    it('the beginning of the tone counts, not when it is recognized', async () => {
        const incoming = await connect();
        reg.keyCall(incoming, '1');
        for (let i = 0; i < 100 && !heard; i++) {
            await sleep(5);
        }
        const signalAt = Date.now();
        await sleep(300);
        call.rtp.emit('tone', '1', signalAt + 100);
        assert.equal(heard, '1');
    });

    it('a held key as RFC 4733 event that begins as a tone counts once', async () => {
        await connect();
        await tone('1');
        const [end] = event(1, 9000);
        const running = Buffer.from(end);
        running[13] = 10; // not the end yet
        for (let i = 0; i < 30; i++) {
            reg.sendRtp(running);
            await sleep(20);
        }
        reg.sendRtp(end);
        await sleep(100);
        assert.equal(heard, '1');
        await sleep(300);
        reg.sendRtp(event(1, 20_000)[0]);
        await sleep(100);
        assert.equal(heard, '11', 'the next event of the same key is a new key');
    });

    it('SIP INFO alone works as before', async () => {
        const incoming = await connect();
        for (const k of '1123') {
            reg.keyCall(incoming, k);
            await sleep(60);
        }
        assert.equal(heard, '1123');
    });

    it('the keys of a PIN are not kept and not logged', async () => {
        await connect();
        call.secretDigits = true;
        for (const k of '4711') {
            await tone(k);
        }
        assert.equal(heard, '4711');
        assert.equal(call.dtmf, '');
        const keyLines = lines.filter(l => l.includes('key as'));
        assert.equal(keyLines.length, 4);
        assert.equal(new Set(keyLines).size, 1, 'the lines do not differ by the key');
    });

    it('a PIN with the same key twice while the prompt is spoken', async () => {
        const incoming = await connect();
        let over = false;
        const say = () => call.rtp.play(silence(3000)).then(() => (over = true));
        const result = askPin(call, { timers, say }, { pin: '1123', prompt: 'PIN', wrong: 'wrong', onWrong: () => {} });
        await sleep(300);
        await tone('1');
        reg.keyCall(incoming, '1');
        for (const k of '123#') {
            await tone(k);
        }
        assert.equal(heard, '1123#');
        assert.equal(over, false, 'the prompt is still spoken');
        assert.equal(await result, 'ok');
        assert.equal(call.dtmf, '');
    });

    it('switched off: tones are not keys', async () => {
        await connect(false);
        await tone('1');
        assert.equal(heard, '');
    });
});
