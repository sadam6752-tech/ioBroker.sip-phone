'use strict';

const assert = require('node:assert/strict');
const { Phone } = require('../../build/lib/phone');
const { tone } = require('../../build/lib/audio/pcm');
const { helpAnswer, COMMANDS } = require('../../build/lib/help');
const { startRegistrar } = require('../helpers/mock-registrar');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * @param {() => boolean} test - Condition
 * @param {number} [ms] - Limit
 */
async function waitFor(test, ms = 5000) {
    const end = Date.now() + ms;
    while (!test()) {
        if (Date.now() > end) {
            throw new Error('timeout');
        }
        await new Promise(r => setTimeout(r, 20));
    }
}

describe('Phone against a mock FRITZ!Box', function () {
    this.timeout(20_000);
    let reg;
    let phone;

    beforeEach(async () => {
        reg = await startRegistrar({
            user: 'iobroker',
            password: 'secret',
            callee: n => {
                if (n === '**611') {
                    return { status: 486 };
                }
                if (n === '**612') {
                    return { ringMs: 60_000 };
                }
                if (n === '**613') {
                    return { digit: '2', digitAfterMs: 300 };
                }
                if (n === '**614') {
                    return { hangupAfterMs: 400 };
                }
                if (n === '**615') {
                    return { digit: '9', digitAfterMs: 300 };
                }
                return { digit: '1', digitAfterMs: 1200 };
            },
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
                rtpPortMin: 41000,
                rtpPortMax: 41019,
                expires: 300,
                nat: 'auto',
                codecs: ['PCMA', 'PCMU'],
                dtmfMode: 'info',
                allowList: '**6*',
                ringSec: 30,
                maxCallSec: 120,
                callsPerHour: 20,
                language: 'de',
                contacts: [
                    { name: 'Alex', number: '0171 555', language: 'ru', confirm: true },
                    { name: 'Alexa', number: '**616' },
                    { name: 'Bob', number: '**613', confirm: true },
                    { name: 'Admin', number: '0171666', confirm: false },
                ],
            },
            timers,
            log,
            audio: { load: async () => tone(440, 300) },
        });
        await phone.start();
        await waitFor(() => phone.registered);
    });

    afterEach(async () => {
        await phone?.stop();
        reg?.close();
    });

    it('registers with Digest and removes old bindings first', () => {
        assert.equal(phone.getStatus().status, 'registered');
        assert.equal(reg.state.contacts.length, 1);
        assert.ok(reg.state.registers >= 4, `${reg.state.registers} REGISTER`); // * with 401, then own with 401
    });

    it('unregisters every binding on stop (Contact: *)', async () => {
        await phone.stop();
        assert.equal(reg.state.contacts.length, 0);
        phone = null;
    });

    it('answers OPTIONS of the registrar', async () => {
        reg.sendOptions();
        await new Promise(r => setTimeout(r, 200));
        // no crash, no change of the registration
        assert.equal(phone.registered, true);
    });

    it('call: dials, sends RTP, speaks and hangs up', async () => {
        const res = await phone.call({ to: '**610', text: 'Hallo' });
        assert.equal(res.result, 'answered');
        assert.equal(reg.state.invites[0].number, '**610');
        assert.match(reg.state.invites[0].sdp, /m=audio 410\d\d RTP\/AVP 8 0 101/);
        assert.ok(reg.state.acks >= 1, 'ACK');
        assert.equal(reg.state.byes, 1, 'BYE');
        assert.ok(reg.state.rtpPackets > 20, `${reg.state.rtpPackets} RTP packets`);
        assert.equal(phone.current, null);
        assert.equal(phone.getCalls().calls[0].result, 'answered');
    });

    it('call: reports busy', async () => {
        const res = await phone.call({ to: '**611', text: 'Hallo' });
        assert.equal(res.result, 'busy');
        assert.equal(reg.state.acks, 1, 'ACK of the 486');
    });

    it('call: cancels after the ring time', async () => {
        const res = await phone.call({ to: '**612', text: 'Hallo', ringSec: 5 });
        assert.equal(res.result, 'no-answer');
        assert.equal(reg.state.cancels, 1);
    });

    it('call: the other side hangs up', async () => {
        phone.audio = { load: async () => tone(440, 3000) };
        const res = await phone.call({ to: '**614', text: 'Hallo' });
        assert.equal(res.result, 'answered');
        assert.equal(reg.state.byes, 0, 'no own BYE');
    });

    it('refuses numbers outside the allow list and emergency numbers without dialling', async () => {
        assert.equal((await phone.call({ to: '0171123', text: 'x' })).reason, 'NOT_ALLOWED');
        assert.equal((await phone.call({ to: '112', text: 'x' })).reason, 'NOT_ALLOWED');
        assert.equal(reg.state.invites.length, 0);
    });

    it('ask: takes the digit sent by SIP INFO', async () => {
        const res = await phone.ask({ to: '**610', text: 'Alarm', answers: { 1: 'confirmed' }, timeoutSec: 10 });
        assert.equal(res.answer, '1');
        assert.equal(res.label, 'confirmed');
        assert.equal(res.number, '**610');
        assert.equal(phone.history[0].result, 'confirmed');
    });

    it('ask: escalates when a digit is not accepted, until someone confirms', async () => {
        const res = await phone.ask({
            to: ['**613', '**610'],
            text: 'Alarm',
            answers: ['1'],
            timeoutSec: 10,
            repeat: 1,
        });
        assert.equal(res.answer, '1');
        assert.equal(res.number, '**610');
        assert.equal(res.attempts.length, 2);
        assert.equal(res.attempts[0].result, 'answered');
    });

    it('ask: the agent key hands the call over to the agent with the message', async () => {
        const talks = [];
        phone.talk = async (call, rule, context) => {
            talks.push({ number: call.number, state: call.state, rule, context });
            await new Promise(r => setTimeout(r, 300));
        };
        const res = await phone.ask({
            to: '**615',
            text: 'Wasseralarm im Keller',
            answers: { 1: 'confirmed' },
            agent: '9',
            language: 'de',
            timeoutSec: 10,
        });
        assert.equal(res.answer, '9');
        assert.equal(res.label, 'agent'); // added to the answers
        assert.equal(res.agent, true);
        await waitFor(() => talks.length === 1 && phone.current === null);
        assert.equal(talks[0].number, '**615');
        assert.equal(talks[0].state, 'connected');
        assert.equal(talks[0].rule.pin, true);
        assert.equal(talks[0].rule.language, 'de');
        assert.deepEqual(talks[0].context, { message: 'Wasseralarm im Keller' });
        await waitFor(() => phone.history[0]?.label === 'agent');
        assert.equal(reg.state.byes, 1, 'own BYE after the conversation');
    });

    it('ask: agentPin false skips the PIN, the other keys still confirm', async () => {
        const talks = [];
        phone.talk = async (call, rule) => {
            talks.push(rule);
        };
        const confirmed = await phone.ask({ to: '**610', text: 'Alarm', agent: '9', timeoutSec: 10 });
        assert.equal(confirmed.answer, '1');
        assert.equal(confirmed.agent, undefined);
        assert.equal(talks.length, 0);
        const res = await phone.ask({ to: '**615', text: 'Alarm', agent: '9', agentPin: false, timeoutSec: 10 });
        assert.equal(res.agent, true);
        await waitFor(() => talks.length === 1);
        assert.equal(talks[0].pin, false);
    });

    it('ask: refuses a wrong agent key and an agent without talk', async () => {
        phone.talk = async () => undefined;
        assert.equal((await phone.ask({ to: '**615', text: 'Alarm', agent: '99' })).reason, 'BAD_REQUEST');
        phone.talk = null;
        assert.equal((await phone.ask({ to: '**615', text: 'Alarm', agent: '9' })).reason, 'NOT_SUPPORTED');
        assert.equal(reg.state.invites.length, 0);
    });

    it('contacts: names to numbers, their numbers allowed, getContacts without numbers', async () => {
        assert.deepEqual(phone.resolve('alex').number, '0171555');
        assert.equal(phone.resolve('Al').reason, 'AMBIGUOUS');
        assert.deepEqual(phone.resolve('Al').candidates, ['Alex', 'Alexa']);
        assert.equal(phone.resolve('Carl').reason, 'NOT_FOUND');
        assert.equal(phone.resolve('**610').number, '**610');
        assert.equal((await phone.call({ to: 'Carl', text: 'x' })).reason, 'NOT_FOUND');
        assert.equal((await phone.call({ to: '0171556', text: 'x' })).reason, 'NOT_ALLOWED');
        assert.equal(reg.state.invites.length, 0);
        const res = await phone.call({ to: 'Alex', text: 'Hallo' });
        assert.equal(res.result, 'answered');
        assert.equal(reg.state.invites[0].number, '0171555'); // a contact needs no line in the allow list
        assert.deepEqual(phone.getContacts().contacts[0], { name: 'Alex', language: 'ru' });
        assert.equal(JSON.stringify(phone.getContacts()).includes('0171'), false);
    });

    it('call agent: with confirm, 1 talks with the agent about the text', async () => {
        const talks = [];
        const texts = [];
        phone.audio = { load: async o => (texts.push(o), tone(440, 300)) };
        phone.talk = async (call, rule, context) => {
            talks.push({ rule, context });
        };
        const res = await phone.call({ to: 'Alex', agent: true, text: 'Tagesbericht', timeoutSec: 10 });
        assert.equal(res.answer, '1');
        assert.equal(res.agent, true);
        await waitFor(() => talks.length === 1 && phone.current === null);
        assert.equal(talks[0].rule.language, 'ru');
        assert.equal(talks[0].rule.pin, true);
        assert.deepEqual(talks[0].context, { message: 'Tagesbericht', name: 'Alex' });
        assert.match(texts[0].text, /^Tagesbericht Нажмите 1/); // the offer in the language of the contact
    });

    it('call agent: with confirm, 2 declines and frees the line', async () => {
        const talks = [];
        const texts = [];
        phone.audio = { load: async o => (texts.push(o.text), tone(440, 300)) };
        phone.talk = async () => {
            talks.push(1);
        };
        const res = await phone.call({ to: 'Bob', agent: true, timeoutSec: 10 });
        assert.match(texts[0], /^Guten (Morgen|Tag|Abend), Bob, hier ist ioBroker\. Drücke die 1/);
        assert.equal(res.answer, '2');
        assert.equal(res.label, 'declined');
        assert.equal(res.agent, undefined);
        assert.equal(phone.current, null);
        assert.equal(reg.state.byes, 1);
        assert.equal(talks.length, 0);
    });

    it('call agent: without confirm the conversation starts at once', async () => {
        const talks = [];
        phone.talk = async (call, rule, context) => {
            talks.push({ state: call.state, rule, context });
        };
        const res = await phone.call({ to: 'Admin', agent: true, agentPin: false });
        assert.equal(res.ok, true);
        assert.equal(res.agent, true);
        await waitFor(() => talks.length === 1 && phone.current === null);
        assert.equal(talks[0].state, 'connected');
        assert.equal(talks[0].rule.pin, false);
        assert.deepEqual(talks[0].context, { message: '', name: 'Admin' });
        phone.talk = null;
        assert.equal((await phone.call({ to: 'Admin', agent: true })).reason, 'NOT_SUPPORTED');
        await new Promise(r => setTimeout(r, 800)); // the mock still sends its digit into the ended call
    });

    /**
     * Records when the next call is connected and when something is played.
     *
     * @returns {Promise<{connected: number, played: number[], call: any}>} filled while the call runs
     */
    async function watchCall() {
        await waitFor(() => phone.current?.state === 'connected');
        const call = phone.current;
        const seen = { connected: Date.now(), played: [], call };
        const play = call.rtp.play.bind(call.rtp);
        call.rtp.play = pcm => {
            seen.played.push(Date.now());
            return play(pcm);
        };
        return seen;
    }

    it('call: startDelayMs waits once after the answer, not before the repeats', async () => {
        const run = phone.call({ to: '**610', text: 'Hallo', repeat: 2, startDelayMs: 1500 });
        const seen = await watchCall();
        await run;
        assert.equal(seen.played.length, 2);
        assert.ok(seen.played[0] - seen.connected > 1300, `first ${seen.played[0] - seen.connected} ms`);
        const gap = seen.played[1] - seen.played[0]; // 300 ms tone + 1000 ms silence
        assert.ok(gap < 1490 + 200, `repeat after ${gap} ms`);
    });

    it('call: the pause comes from the settings, 600 ms without them', async () => {
        let run = phone.call({ to: '**610', text: 'Hallo' });
        let seen = await watchCall();
        await run;
        const usual = seen.played[0] - seen.connected;
        assert.ok(usual > 400 && usual < 1000, `default ${usual} ms`);
        phone.config.startDelayMs = 1500;
        run = phone.call({ to: '**610', text: 'Hallo' });
        seen = await watchCall();
        await run;
        assert.ok(seen.played[0] - seen.connected > 1300);
    });

    it('call: hanging up in a long pause frees the phone at once', async () => {
        const start = Date.now();
        await phone.call({ to: '**614', text: 'Hallo', startDelayMs: 10_000 });
        assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
        assert.equal(phone.current, null);
    });

    it('ask: confirmDelayMs waits between the key and the confirmation', async () => {
        const run = phone.ask({ to: '**610', text: 'Alarm', confirmText: 'Danke', confirmDelayMs: 1000 });
        const seen = await watchCall();
        let pressed = 0;
        seen.call.on('dtmf', () => (pressed = Date.now()));
        assert.equal((await run).answer, '1');
        const wait = seen.played.at(-1) - pressed;
        assert.ok(wait > 900 && wait < 1600, `confirmation after ${wait} ms`);
    });

    it('ask: a key in the pause counts, with speech too, and the message is not played', async () => {
        phone.stt = { transcribe: async () => '' };
        for (const speech of [false, true]) {
            const run = phone.ask({ to: '**615', text: 'Alarm', speech, startDelayMs: 3000, timeoutSec: 10 });
            const seen = await watchCall();
            assert.equal((await run).answer, '9');
            assert.equal(seen.played.length, 1, 'only the confirmation');
        }
    });

    it('ask: a spoken answer is confirmed without the pause', async () => {
        phone.waitForAnswer = async () => ({ answer: 'yes', text: 'ja' });
        const start = Date.now();
        await phone.ask({ to: '**610', text: 'Alarm', speech: true, confirmDelayMs: 5000 });
        assert.ok(Date.now() - start < 3000);
    });

    it('ask: NO_ANSWER when nobody confirms', async () => {
        const res = await phone.ask({ to: ['**611'], text: 'Alarm', timeoutSec: 10 });
        assert.equal(res.reason, 'NO_ANSWER');
        assert.equal(res.attempts[0].result, 'busy');
    });

    it('sends digits by SIP INFO during a call', async () => {
        phone.audio = { load: async () => tone(440, 2000) };
        const running = phone.call({ to: '**610', text: 'Hallo' });
        await waitFor(() => phone.current?.state === 'connected');
        assert.deepEqual(await phone.sendDtmf({ digits: '1#' }), { ok: true });
        await running;
        assert.deepEqual(reg.state.infos, ['Signal=1\r\nDuration=160\r\n', 'Signal=#\r\nDuration=160\r\n']);
    });

    it('one call at a time', async () => {
        phone.audio = { load: async () => tone(440, 1500) };
        const running = phone.call({ to: '**610', text: 'Hallo' });
        await waitFor(() => !!phone.current);
        assert.equal((await phone.call({ to: '**620', text: 'x' })).reason, 'BUSY');
        await running;
    });

    it('one call at a time also when two start while the speech is made', async () => {
        phone.audio = { load: () => new Promise(r => setTimeout(() => r(tone(440, 300)), 200)) };
        const [a, b] = await Promise.all([
            phone.call({ to: '**610', text: 'eins' }),
            phone.call({ to: '**620', text: 'zwei' }),
        ]);
        assert.equal(reg.state.invites.length, 1);
        assert.equal(b.reason, 'BUSY');
        assert.equal(a.error, undefined);
    });
});

describe('help', () => {
    it('answers {help, commands} and declares it in io-package.json', () => {
        const a = helpAnswer();
        assert.equal(typeof a.help, 'string');
        for (const c of a.commands) {
            assert.equal(typeof c.command, 'string');
            assert.equal(typeof c.write, 'boolean');
        }
        assert.deepEqual(
            COMMANDS.filter(c => c.standard).map(c => c.standard),
            ['phone.call', 'phone.hangup', 'phone.getCalls'],
        );
        const io = require('../../io-package.json');
        assert.equal(io.common.supportedMessages.help, true);
        assert.equal(io.common.messagebox, true);
    });

    it('the text describes every command and every state', () => {
        const { help } = helpAnswer();
        for (const c of COMMANDS.filter(c => c.command !== 'help')) {
            assert.ok(help.includes(`\n- ${c.command} {`), `command ${c.command} is not described`);
        }
        const io = require('../../io-package.json');
        for (const o of io.instanceObjects.filter(o => o.type === 'state')) {
            assert.ok(help.includes(o._id), `state ${o._id} is not described`);
        }
        assert.ok(help.length < 20000, 'pi-agent cuts a longer help');
    });

    it('every command of the help is handled in main.ts', () => {
        const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../src/main.ts'), 'utf8');
        for (const c of COMMANDS) {
            assert.ok(src.includes(`'${c.command}'`), c.command);
        }
    });
});
