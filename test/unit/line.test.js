'use strict';

const assert = require('node:assert/strict');
const { Phone } = require('../../build/lib/phone');
const { tone, silence } = require('../../build/lib/audio/pcm');
const { phrasesFor } = require('../../build/lib/speech');
const { startRegistrar } = require('../helpers/mock-registrar');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitFor(test, ms = 5000) {
    const end = Date.now() + ms;
    while (!test()) {
        if (Date.now() > end) {
            throw new Error('timeout');
        }
        await sleep(10);
    }
}

describe('One line for several calls', function () {
    this.timeout(20_000);
    let reg;
    let phone;
    let texts;
    let talking;
    const numbers = () => reg.state.invites.map(i => i.number).filter((n, i, a) => n !== a[i - 1]);

    async function start(config = {}) {
        texts = [];
        talking = null;
        reg = await startRegistrar({
            user: 'iobroker',
            password: 'secret',
            callee: n =>
                n === '**612'
                    ? { ringMs: 60_000 }
                    : n === '**620'
                      ? {}
                      : { digit: '1', digitAfterMs: 300, hd: n === '**630' },
        });
        phone = new Phone({
            config: {
                registrar: '127.0.0.1',
                registrarPort: reg.port,
                username: 'iobroker',
                password: 'secret',
                displayName: 'ioBroker',
                localAddress: '127.0.0.1',
                sipPort: 0,
                rtpPortMin: 41300,
                rtpPortMax: 41339,
                expires: 300,
                nat: 'auto',
                codecs: ['PCMA', 'PCMU'],
                dtmfMode: 'info',
                allowList: '**6*',
                ringSec: 30,
                maxCallSec: 120,
                callsPerHour: 20,
                startDelayMs: 0,
                language: 'de',
                incomingRules: [{ number: '**611', action: 'agent', language: 'ru' }],
                incomingDefault: 'ignore',
                ...config,
            },
            timers,
            log,
            audio: {
                load: async m => {
                    texts.push(m.text);
                    return m.text === 'long' ? silence(60_000) : tone(440, 200);
                },
            },
            talk: async c => {
                talking = c;
                await c.ended;
            },
        });
        await phone.start();
        await waitFor(() => phone.registered);
    }
    afterEach(async () => {
        await phone?.stop();
        reg?.close();
    });

    it('without waiting a second call is BUSY at once, with waitSec it follows the first', async () => {
        await start();
        const first = phone.call({ to: '**610', text: 'a' });
        await waitFor(() => phone.current);
        assert.equal((await phone.call({ to: '**611', text: 'b' })).reason, 'BUSY');
        const second = await phone.call({ to: '**611', text: 'b', waitSec: 10 });
        assert.equal(second.result, 'answered');
        assert.equal((await first).result, 'answered');
        assert.deepEqual(numbers(), ['**610', '**611']);
    });

    it('the setting applies to every call, and waiting ends after its time', async () => {
        await start({ busyWaitSec: 1 });
        const long = phone.call({ to: '**620', text: 'long' });
        await waitFor(() => phone.current?.state === 'connected');
        const begin = Date.now();
        const res = await phone.ask({ to: ['**610'], text: 'b' });
        assert.equal(res.reason, 'BUSY');
        assert.ok(Date.now() - begin >= 950);
        await phone.hangup();
        await long;
        assert.equal((await phone.ask({ to: '**610', text: 'b' })).answer, '1', 'the line is free again');
    });

    it('several waiting calls go one after the other in their order, priority first', async () => {
        await start({ busyWaitSec: 15 });
        const urgent = phone.ask({ to: '**610', text: 'a', priority: true });
        await waitFor(() => phone.current);
        const calls = [
            phone.ask({ to: '**613', text: 'b' }),
            phone.ask({ to: '**614', text: 'c' }),
            phone.ask({ to: '**615', text: 'd', priority: true }),
        ];
        const all = await Promise.all([urgent, ...calls]);
        assert.deepEqual(
            all.map(a => a.answer),
            ['1', '1', '1', '1'],
        );
        assert.deepEqual(numbers(), ['**610', '**615', '**613', '**614']);
        assert.equal(reg.state.byes, 4, 'nobody was called twice');
    });

    it('a priority call ends a conversation after a notice', async () => {
        await start();
        reg.callPhone();
        await waitFor(() => talking?.state === 'connected');
        const res = await phone.ask({ to: '**610', text: 'water', priority: true });
        assert.equal(res.answer, '1');
        assert.equal(talking.state, 'ended');
        assert.ok(texts.includes(phrasesFor('ru').interrupted), 'in the language of the rule');
        assert.match(talking.reason, /important/);
        assert.equal((await phone.call({ to: '**613', text: 'x' })).result, 'answered', 'the line is free again');
    });

    it('an answer of the agent does not cut the notice off, and is not heard after it', async () => {
        await start();
        phone.audio.load = async m => (m.text === phrasesFor('ru').interrupted ? tone(440, 1500) : tone(440, 200));
        reg.callPhone();
        await waitFor(() => talking?.state === 'connected');
        const rtp = talking.rtp;
        const call = phone.ask({ to: '**610', text: 'water', priority: true });
        const begin = Date.now();
        await sleep(500);
        rtp.stopPlaying();
        const answer = rtp.play(tone(440, 5000)).then(
            () => 'played',
            e => e.message,
        );
        await waitFor(() => talking.state === 'ended');
        const took = Date.now() - begin;
        assert.ok(took >= 1500 && took < 3000, `${took} ms`);
        assert.equal(await answer, 'call ended');
        assert.equal((await call).answer, '1');
    });

    it('a caller who hangs up while the speech is made is in the history, without a warning', async () => {
        await start();
        const warnings = [];
        log.warn = t => warnings.push(t);
        phone.talk = async c => {
            await c.hangup();
            throw new Error('call ended');
        };
        reg.callPhone();
        await waitFor(() => phone.history.length);
        log.warn = () => undefined;
        assert.equal(phone.history[0].direction, 'in');
        assert.deepEqual(warnings, []);
    });

    it('an interrupted ask calls the same number again', async () => {
        await start({ busyWaitSec: 0 });
        const low = phone.ask({ to: ['**620', '**613'], text: 'low', timeoutSec: 10 });
        await waitFor(() => phone.current?.state === 'connected');
        const high = await phone.ask({ to: '**610', text: 'high', priority: true });
        assert.equal(high.answer, '1');
        await waitFor(() => phone.current?.number === '**620');
        await phone.hangup(); // nobody confirms there: the next number
        const res = await low;
        assert.equal(res.number, '**613');
        assert.deepEqual(
            res.attempts.map(a => [a.number, !!a.error]),
            [
                ['**620', true],
                ['**620', false],
                ['**613', false],
            ],
        );
        assert.deepEqual(numbers(), ['**620', '**610', '**620', '**613']);
    });

    it('a priority call cancels one that still rings', async () => {
        await start();
        const rings = phone.call({ to: '**612', text: 'a' });
        await waitFor(() => phone.current?.state === 'ringing');
        assert.equal((await phone.ask({ to: '**610', text: 'b', priority: true })).answer, '1');
        assert.equal((await rings).result, 'cancelled');
    });

    it('a number that may not be called interrupts nobody', async () => {
        await start();
        reg.callPhone();
        await waitFor(() => talking?.state === 'connected');
        const res = await phone.call({ to: '0900123', text: 'x', priority: true });
        assert.equal(res.reason, 'NOT_ALLOWED');
        assert.equal(talking.state, 'connected');
    });

    it('ordinary calls do not use up the hourly limit of the important ones', async () => {
        await start({ callsPerHour: 1 });
        assert.equal((await phone.ask({ to: '**610', text: 'a' })).answer, '1');
        assert.equal((await phone.ask({ to: '**610', text: 'a' })).reason, 'NOT_ALLOWED');
        assert.equal((await phone.ask({ to: '**610', text: 'a', priority: true })).answer, '1');
        assert.equal((await phone.ask({ to: '**610', text: 'a', priority: true })).reason, 'NOT_ALLOWED');
        assert.equal((await phone.ask({ to: '**610', text: 'a' })).reason, 'NOT_ALLOWED', 'not BUSY');
    });

    it('a stop does not leave waiting calls behind', async () => {
        await start();
        void phone.call({ to: '**620', text: 'long' });
        await waitFor(() => phone.current?.state === 'connected');
        const waiting = phone.call({ to: '**610', text: 'b', waitSec: 600 });
        await sleep(50);
        await phone.stop();
        assert.equal((await waiting).reason, 'NOT_CONNECTED');
    });

    it('speaks G.722 when it is set and the other side takes it, else PCMA', async () => {
        await start({ codecs: ['G722', 'PCMA', 'PCMU'], allowList: '**6*' });
        let codec = '';
        phone.on('call', c => (codec = c.codec || codec));
        assert.equal((await phone.ask({ to: '**630', text: 'a' })).answer, '1');
        assert.equal(codec, 'G722');
        assert.deepEqual([reg.state.rtpType, reg.state.rtpLength], [9, 172]);
        assert.match(reg.state.invites[0].sdp, /RTP\/AVP 9 8 0 101/);
        assert.equal((await phone.ask({ to: '**610', text: 'a' })).answer, '1');
        assert.equal(codec, 'PCMA');
        assert.deepEqual([reg.state.rtpType, reg.state.rtpLength], [8, 172]);
    });
});
