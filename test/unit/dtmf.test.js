'use strict';

const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { DtmfDetector, KeyFilter } = require('../../build/lib/audio/dtmf');
const { concat, silence } = require('../../build/lib/audio/pcm');
const g711 = require('../../build/lib/audio/g711');
const { RtpSession } = require('../../build/lib/rtp');
const { SrtpContext, newKeySalt } = require('../../build/lib/srtp');
const { Phone } = require('../../build/lib/phone');
const { startRegistrar } = require('../helpers/mock-registrar');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const sleep = ms => new Promise(r => setTimeout(r, ms));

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
    /** @param {Array<[string, 'signal' | 'tone', number]>} list - key, source and time */
    const count = list => {
        const f = new KeyFilter();
        return list
            .filter(([k, s, t]) => f.accept(k, s, t))
            .map(([k]) => k)
            .join('');
    };

    it('counts a key once, whichever source is first', () => {
        assert.equal(count([['1', 'signal', 0], ['1', 'tone', 80], ['2', 'tone', 900]]), '12'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['1', 'signal', 700], ['2', 'tone', 900]]), '12'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['2', 'tone', 200], ['1', 'signal', 300], ['2', 'signal', 500]]), '12'); // prettier-ignore
    });

    it('counts the same key twice from one source, and when both sources report both', () => {
        assert.equal(count([['1', 'signal', 0], ['1', 'signal', 200]]), '11'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['1', 'tone', 200]]), '11'); // prettier-ignore
        assert.equal(count([['1', 'signal', 0], ['1', 'tone', 50], ['1', 'tone', 250]]), '11'); // prettier-ignore
        assert.equal(count([['1', 'tone', 0], ['1', 'tone', 200], ['1', 'signal', 250], ['1', 'signal', 400]]), '11'); // prettier-ignore
    });

    it('a key much later is a new one', () => {
        assert.equal(count([['1', 'signal', 0], ['1', 'tone', 1500]]), '11'); // prettier-ignore
    });

    it('a held key: the signal comes when it is released', () => {
        const f = new KeyFilter();
        assert.equal(f.accept('1', 'tone', 0), true);
        for (let t = 20; t <= 3000; t += 20) {
            f.toneOn(t);
        }
        assert.equal(f.accept('1', 'signal', 3200), false);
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

    it('SRTP', async () => {
        await start(true);
        const crypto = { tag: 1, suite: 'AES_CM_128_HMAC_SHA1_80', keySalt: newKeySalt() };
        rtp.srtpRx = new SrtpContext(crypto);
        const tx = new SrtpContext(crypto);
        await send(packets(typed('12')).map(p => tx.protect(p)));
        assert.equal(got, '12');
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

    it('an event that starts as a tone and is held: the filter hears that it goes on', async () => {
        await start(true);
        let held = 0;
        rtp.on('tone-on', () => held++);
        const running = event(1, 9000)[0];
        running[13] = 10; // not the end yet
        await send([running, running, running]);
        assert.equal(held, 3);
        assert.equal(got, '');
    });

    it('goes on after the remote starts again with another timestamp', async () => {
        await start(true);
        await send(packets(typed('1'), 'PCMA', { seq: 1, ts: 900_000 }));
        await send(packets(typed('2'), 'PCMA', { seq: 1, ts: 1000 }));
        assert.equal(got, '12');
    });

    it('stops looking for tones once the remote sends RFC 4733 events', async () => {
        await start(true);
        await send(event(5, 9000));
        await send(packets(typed('12'), 'PCMA', { seq: 600, ts: 20_000 }));
        assert.equal(got, '(5)');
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
        await sleep(100);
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

    it('switched off: tones are not keys', async () => {
        await connect(false);
        await tone('1');
        assert.equal(heard, '');
    });
});
