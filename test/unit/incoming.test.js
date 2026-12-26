'use strict';

const assert = require('node:assert/strict');
const { Phone, matchRule, matchSpoken } = require('../../build/lib/phone');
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

    beforeEach(async () => {
        talks = [];
        reg = await startRegistrar({ user: 'iobroker', password: 'secret' });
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
                ],
                incomingDefault: 'ignore',
            },
            timers,
            log,
            audio: { load: async () => tone(440, 300) },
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
});
