'use strict';

const assert = require('node:assert/strict');
const { Phone, ROUTE_LATE_MAX, ROUTE_LATE_MS, matchRule, matchSpoken } = require('../../build/lib/phone');
const { tone } = require('../../build/lib/audio/pcm');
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
        await sleep(20);
    }
}

describe('Incoming call rules', () => {
    const rules = [
        { number: '**611', action: 'agent', language: 'de' },
        { number: '0171*', action: 'reject' },
        { number: '*', action: 'ignore' },
    ];

    it('takes the first matching rule', () => {
        assert.equal(matchRule('**611', rules).action, 'agent');
        assert.equal(matchRule('01711234', rules).action, 'reject');
        assert.equal(matchRule('0301234', rules).action, 'ignore');
    });

    it('"*" alone matches every caller, also one without number', () => {
        assert.equal(matchRule('', rules).action, 'ignore');
        assert.equal(matchRule('', rules.slice(0, 2)), null);
        assert.equal(matchRule('0301234', rules.slice(0, 2)), null);
    });
});

describe('Spoken answers of ask', () => {
    it('matches the words of a label', () => {
        assert.equal(matchSpoken('Ja, bitte', { 1: 'ja', 2: 'nein' }), '1');
        assert.equal(matchSpoken('Nein.', { 1: 'ja', 2: 'nein' }), '2');
        assert.equal(matchSpoken('ich komme sofort', { 1: 'ich komme', 2: 'nein' }), '1');
    });

    it('understands yes and no for yes/no labels in another language', () => {
        assert.equal(matchSpoken('да', { 1: 'yes', 2: 'no' }), '1');
        assert.equal(matchSpoken('нет', { 1: 'yes', 2: 'no' }), '2');
    });

    it('without answers only a yes confirms', () => {
        assert.equal(matchSpoken('Ja', null), 'yes');
        assert.equal(matchSpoken('vielleicht später', null), '');
        assert.equal(matchSpoken('', null), '');
    });
});

describe('Incoming calls against a mock FRITZ!Box', function () {
    this.timeout(20_000);
    let reg;
    let phone;
    let talks;
    let mailboxes;
    let pins;

    beforeEach(async () => {
        pins = 0;
        talks = [];
        mailboxes = [];
        reg = await startRegistrar({
            user: 'iobroker',
            password: 'secret',
            callee: number =>
                number === '**620' ? { ringMs: 300, hangupAfterMs: 1500 } : number === '**621' ? { ringMs: 5000 } : {},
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
                rtpPortMin: 41100,
                rtpPortMax: 41119,
                expires: 300,
                nat: 'auto',
                codecs: ['PCMA', 'PCMU'],
                dtmfMode: 'info',
                allowList: '**6*',
                ringSec: 30,
                maxCallSec: 120,
                callsPerHour: 20,
                incomingRules: [
                    { number: '**611', action: 'agent', language: 'de' },
                    { number: '**612', action: 'reject' },
                    { number: '**614', action: 'script', pin: false },
                    { number: '**615', action: 'script', script: 'script.js.Telefon.Menu', pin: false },
                    { number: '**616', action: 'script', pin: true },
                ],
                incomingDefault: 'ignore',
            },
            timers,
            log,
            audio: { load: async () => tone(440, 300) },
            // the PIN is 1#; anything else hangs up
            scriptPin: async call => {
                pins++;
                const digit = await new Promise(r => call.once('dtmf', r));
                await sleep(100); // the # comes after it
                call.secretDigits = false;
                if (digit !== '1') {
                    await call.hangup();
                }
                return digit === '1';
            },
            mailbox: async (call, rule, callBack) => {
                mailboxes.push(rule);
                if (rule.language === 'callback') {
                    // **620 answers and hangs up by itself; **699 is in the allow list, 110 is an emergency number
                    const allowed = [callBack.canCall('**699'), callBack.canCall('110'), callBack.canCall('**620')];
                    const result = await callBack.call('**620');
                    mailboxes.push({ allowed, result, state: call.state });
                    return 'back';
                }
                await call.rtp.play(tone(440, 600)); // the caller presses keys meanwhile
                return rule.language === 'nopin' ? 'noPin' : 'back';
            },
            talk: async (call, rule) => {
                talks.push({ call, rule });
                await call.rtp.play(tone(440, 400));
                if (rule.greeting === 'wait') {
                    await call.ended; // until the caller hangs up
                } else {
                    await call.hangup();
                }
            },
        });
        await phone.start();
        await waitFor(() => phone.registered);
    });

    afterEach(async () => {
        await phone?.stop();
        reg?.close();
    });

    it('answers a caller of an agent rule, talks and hangs up', async () => {
        const c = reg.callPhone();
        await waitFor(() => reg.state.byes === 1);
        assert.deepEqual(c.statuses.slice(0, 2), ['180 INVITE', '200 INVITE']);
        assert.match(c.answerSdp, /m=audio 411\d\d RTP\/AVP 8 /);
        assert.equal(talks.length, 1);
        assert.equal(talks[0].rule.language, 'de');
        assert.equal(talks[0].call.direction, 'in');
        assert.equal(talks[0].call.number, '**611');
        assert.equal(talks[0].call.name, 'Wohnen');
        assert.ok(reg.state.rtpPackets > 10, `${reg.state.rtpPackets} RTP packets`);
        await waitFor(() => phone.history.length === 1);
        assert.equal(phone.history[0].direction, 'in');
        assert.equal(phone.history[0].result, 'answered');
        assert.equal(phone.current, null);
    });

    it('leaves a caller without rule to the other phones (480)', async () => {
        const c = reg.callPhone({ from: '<sip:0301234@fritz.box>' });
        await waitFor(() => c.statuses.length > 0);
        assert.deepEqual(c.statuses, ['480 INVITE']);
        assert.equal(talks.length, 0);
        assert.equal(phone.history[0].result, 'rejected');
    });

    it('rejects by rule (603)', async () => {
        const c = reg.callPhone({ from: '<sip:**612@fritz.box>' });
        await waitFor(() => c.statuses.length > 0);
        assert.deepEqual(c.statuses, ['603 INVITE']);
    });

    it('a caller who hangs up while it rings is a missed call (487)', async () => {
        const c = reg.callPhone();
        await waitFor(() => c.statuses.includes('180 INVITE'));
        reg.cancelCall(c);
        await waitFor(() => c.statuses.includes('487 INVITE'));
        assert.ok(c.statuses.includes('200 CANCEL'));
        await sleep(700);
        assert.equal(talks.length, 0);
        assert.equal(phone.history[0].result, 'missed');
    });

    it('is busy (486) for a second call and ends when the caller hangs up', async () => {
        phone.config.incomingRules[0].greeting = 'wait'; // the talk does not hang up itself
        const first = reg.callPhone();
        await waitFor(() => first.statuses.includes('200 INVITE'));
        const second = reg.callPhone({ from: '<sip:**613@fritz.box>' });
        await waitFor(() => second.statuses.length > 0);
        assert.deepEqual(second.statuses, ['486 INVITE']);
        reg.byeCall(first);
        await waitFor(() => first.statuses.includes('200 BYE'));
        await waitFor(() => phone.current === null);
        assert.equal(reg.state.byes, 0, 'no own BYE');
    });

    it('a conversation has its own longest time, not the one of outgoing calls', async () => {
        phone.config.incomingRules[0].greeting = 'wait';
        phone.config.maxCallSec = 1;
        phone.config.maxTalkSec = 3;
        const c = reg.callPhone();
        await waitFor(() => c.statuses.includes('200 INVITE'));
        await sleep(1500);
        assert.ok(phone.current, 'still talking after the outgoing limit');
        await waitFor(() => reg.state.byes === 1, 4000);
        await waitFor(() => phone.current === null);
    });

    it('sends the 200 OK again until the ACK comes', async () => {
        phone.config.incomingRules[0].greeting = 'wait';
        const c = reg.callPhone({ ack: false });
        await waitFor(() => c.oks >= 3, 6000);
        reg.byeCall(c);
        await waitFor(() => phone.current === null);
    });

    it('a second INVITE of the same call (forked to another registration) gets 482, the call goes on', async () => {
        phone.config.incomingRules[0].greeting = 'wait';
        const c = reg.callPhone();
        await waitFor(() => c.statuses.includes('200 INVITE'));
        reg.forkCall(c);
        await waitFor(() => c.statuses.includes('482 INVITE'));
        assert.equal(talks.length, 1);
        assert.ok(phone.current, 'the call goes on');
        reg.byeCall(c);
        await waitFor(() => phone.current === null);
    });

    describe('routed by a script (rule action "script")', () => {
        let incoming;
        beforeEach(() => {
            incoming = [];
            phone.on('incoming', ev => incoming.push(ev));
        });

        it('names the call, a script answers, plays, takes a key and hangs up', async () => {
            const c = reg.callPhone({ from: '"Oma" <sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            assert.equal(incoming[0].number, '**614');
            assert.equal(incoming[0].name, 'Oma');
            assert.ok(c.statuses.includes('180 INVITE'));
            assert.deepEqual(await phone.route({ call: incoming[0].id, action: 'answer' }), { ok: true });
            await waitFor(() => c.statuses.includes('200 INVITE'));
            assert.deepEqual(await phone.route({ action: 'play', text: 'Menu' }), { ok: true });
            const asked = phone.route({ action: 'digit', timeoutSec: 5 });
            await sleep(200);
            reg.keyCall(c, '2');
            assert.deepEqual(await asked, { ok: true, digit: '2' });
            // no key in time: empty
            assert.deepEqual(await phone.route({ action: 'digit', timeoutSec: 1 }), { ok: true, digit: '' });
            assert.deepEqual(await phone.route({ action: 'end' }), { ok: true });
            await waitFor(() => reg.state.byes === 1);
            await waitFor(() => phone.history.length === 1);
            assert.equal(phone.history[0].label, 'script');
            assert.equal((await phone.route({ action: 'answer' })).reason, 'NOT_FOUND');
        });

        it('a script that goes on after the end of the call gets its answers late, with one warning', async () => {
            const warnings = [];
            const late = [];
            phone.log = { ...log, warn: t => warnings.push(t) };
            phone.timers = { ...timers, setTimeout: (f, ms) => (ms === ROUTE_LATE_MS ? late.push(f) : setTimeout(f, ms)) };
            reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            const call = incoming[0].id;
            await phone.route({ call, action: 'answer' });
            await phone.route({ call, action: 'end' });
            await waitFor(() => phone.current === null);
            for (let i = 0; i < ROUTE_LATE_MAX; i++) {
                assert.equal((await phone.route({ call, action: 'digit' })).reason, 'NOT_FOUND');
            }
            assert.deepEqual([warnings.length, late.length], [0, 0]);
            const waiting = [1, 2].map(() => phone.route({ call, action: 'digit' }));
            await waitFor(() => late.length === 2);
            assert.equal(warnings.length, 1);
            // the next call is not slowed down
            reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 2);
            assert.deepEqual(await phone.route({ call: incoming[1].id, action: 'answer' }), { ok: true });
            await phone.route({ call: incoming[1].id, action: 'end' });
            late.forEach(f => f());
            assert.equal((await waiting[0]).reason, 'NOT_FOUND');
        });

        it('a key pressed during the message is kept for the next question', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            await phone.route({ action: 'answer' });
            await waitFor(() => c.statuses.includes('200 INVITE'));
            setTimeout(() => reg.keyCall(c, '7'), 100);
            await phone.route({ action: 'play', text: 'long' });
            assert.deepEqual(await phone.route({ action: 'digit', timeoutSec: 1 }), { ok: true, digit: '7' });
            await phone.route({ action: 'end' });
        });

        it('without a script the default action applies after 3 s', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            await sleep(1000);
            assert.equal(c.statuses.filter(s => !s.startsWith('1')).length, 0, 'still ringing');
            await waitFor(() => c.statuses.includes('480 INVITE'), 4000);
        });

        it('names the script of the rule; without it the default action applies at once', async () => {
            const c = reg.callPhone({ from: '<sip:**615@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            assert.equal(incoming[0].script, 'script.js.Telefon.Menu');
            const t = Date.now();
            phone.noScript(incoming[0].id);
            await waitFor(() => c.statuses.includes('480 INVITE'), 1000);
            assert.ok(Date.now() - t < 1000, 'not after the 3 s wait');
            // a rule without a script: any script
            reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 2);
            assert.equal(incoming[1].script, '');
            await phone.route({ action: 'end', how: 'busy' });
        });

        it('a second INVITE of the same call (fork to another registration) gets 482, the call goes on', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            reg.forkCall(c);
            await waitFor(() => c.statuses.includes('482 INVITE'));
            assert.equal(incoming.length, 1);
            assert.deepEqual(await phone.route({ action: 'answer' }), { ok: true });
            await waitFor(() => c.statuses.includes('200 INVITE'));
            await phone.route({ action: 'end' });
        });

        it('a rule with the PIN asks for it before the script gets the caller', async () => {
            const c = reg.callPhone({ from: '<sip:**616@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            let answered = false;
            const answer = phone.route({ action: 'answer' }).then(r => ((answered = true), r));
            await waitFor(() => pins === 1);
            const play = phone.route({ action: 'play', text: 'Menu' }); // waits for the PIN as well
            await sleep(300);
            assert.equal(answered, false, 'the script waits for the PIN');
            assert.equal(phone.current.secretDigits, true);
            reg.keyCall(c, '1');
            reg.keyCall(c, '#');
            assert.deepEqual(await answer, { ok: true });
            assert.deepEqual(await play, { ok: true });
            assert.equal(pins, 1, 'asked once for both commands');
            // the PIN is not a key of the menu
            assert.deepEqual(await phone.route({ action: 'digit', timeoutSec: 1 }), { ok: true, digit: '' });
            // the agent and the answering machine do not ask again, also when the script asks for the PIN
            await phone.route({ action: 'mailbox', pin: false });
            assert.equal(mailboxes[0].pin, true);
            assert.equal(mailboxes[0].pinPassed, true);
            await phone.route({ action: 'agent' });
            assert.equal(talks[0].rule.pinPassed, true);
            assert.equal(pins, 1);
            await waitFor(() => phone.current === null);
        });

        it('a wrong PIN ends the call, the script gets nothing', async () => {
            const c = reg.callPhone({ from: '<sip:**616@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            const res = phone.route({ action: 'transfer', to: '**620' });
            await waitFor(() => pins === 1);
            reg.keyCall(c, '2');
            assert.equal((await res).reason, 'NOT_CONNECTED');
            assert.equal(reg.state.invites.length, 0, 'nobody was called');
            await waitFor(() => phone.current === null);
        });

        it('the PIN cannot be asked (no speech): the call ends, the script gets nothing', async () => {
            phone.scriptPin = async () => {
                throw new Error('no speech');
            };
            const c = reg.callPhone({ from: '<sip:**616@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            assert.equal((await phone.route({ action: 'play', text: 'Menu' })).reason, 'NOT_CONNECTED');
            assert.ok(c.statuses.includes('200 INVITE'));
            await waitFor(() => phone.current === null);
        });

        it('a rule with the PIN: rejecting needs none, a rule without it never asks', async () => {
            const c = reg.callPhone({ from: '<sip:**616@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            await phone.route({ action: 'end', how: 'busy' });
            await waitFor(() => c.statuses.includes('486 INVITE'));
            await waitFor(() => phone.current === null);
            reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 2);
            assert.deepEqual(await phone.route({ action: 'answer' }), { ok: true });
            await phone.route({ action: 'mailbox' });
            assert.equal(mailboxes[0].pinPassed, false);
            await phone.route({ action: 'end' });
            assert.equal(pins, 0);
        });

        it('a ringing call can be rejected as busy', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            await phone.route({ action: 'end', how: 'busy' });
            await waitFor(() => c.statuses.includes('486 INVITE'));
        });

        it('lets the caller listen to the answering machine and goes on with the script', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            setTimeout(() => reg.keyCall(c, '2'), 700);
            assert.deepEqual(await phone.route({ action: 'mailbox' }), { ok: true });
            assert.equal(mailboxes.length, 1);
            assert.equal(mailboxes[0].pin, true);
            assert.equal(mailboxes[0].fromScript, true);
            // the keys of the answering machine are no answer to the next question
            assert.deepEqual(await phone.route({ action: 'digit', timeoutSec: 1 }), { ok: true, digit: '' });
            assert.equal((await phone.route({ action: 'mailbox', pin: false, language: 'nopin' })).reason, 'NO_PIN');
            assert.equal(mailboxes[1].pin, false);
            await phone.route({ action: 'end' });
        });

        it('the answering machine calls back, the caller stays on the line', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            assert.deepEqual(await phone.route({ action: 'mailbox', language: 'callback' }), { ok: true });
            assert.deepEqual(mailboxes[1], { allowed: [true, false, true], result: 'answered', state: 'connected' });
            await phone.route({ action: 'end' });
        });

        it('puts the caller through and joins both calls until one hangs up', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            const res = await phone.route({ action: 'transfer', to: '**620', ringSec: 10 });
            assert.equal(res.ok, true);
            assert.equal(res.answered, true);
            assert.equal(reg.state.invites.at(-1).number, '**620');
            assert.ok(c.statuses.includes('200 INVITE'), 'the caller was answered for the ringing tone');
            await waitFor(() => phone.current === null);
            assert.ok(reg.state.byes >= 1, 'the caller was hung up when the other side hung up');
            assert.ok(phone.history.some(h => h.label === 'transfer' && h.number === '**620'));
        });

        it('putting through counts for the calls per hour', async () => {
            reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            while (phone.limit.take()) {
                // uses up the calls of this hour
            }
            const res = await phone.route({ action: 'transfer', to: '**620' });
            assert.equal(res.reason, 'NOT_ALLOWED');
            assert.equal(reg.state.invites.length, 0);
            assert.equal(phone.current.state, 'connected', 'the menu goes on');
            await phone.route({ action: 'end' });
        });

        it('putting through: a number outside the allow list is refused, nobody answering is reported', async () => {
            const c = reg.callPhone({ from: '<sip:**614@fritz.box>' });
            await waitFor(() => incoming.length === 1);
            assert.equal((await phone.route({ action: 'transfer', to: '0301234' })).reason, 'NOT_ALLOWED');
            const res = await phone.route({ action: 'transfer', to: '**621', ringSec: 5 });
            assert.equal(res.answered, false);
            assert.equal(reg.state.cancels, 1);
            await phone.route({ action: 'end' });
            await waitFor(() => phone.current === null);
            assert.ok(c.statuses.includes('200 INVITE'));
        });
    });
});
