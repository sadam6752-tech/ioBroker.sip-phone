'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Phone } = require('../../build/lib/phone');
const { tone, silence } = require('../../build/lib/audio/pcm');
const { runDialog } = require('../../build/lib/dialog');
const {
    addMessage,
    beep,
    captureAudio,
    messageFile,
    messagesOf,
    MIN_SPEECH_MS,
    recordMessage,
    removeMessages,
    speechMsOf,
    strangersAgent,
    updateMessage,
} = require('../../build/lib/voicemail');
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

/** 20 ms frames of a signal */
function frames(pcm) {
    const out = [];
    for (let i = 0; i + 320 <= pcm.length; i += 320) {
        out.push(pcm.subarray(i, i + 320));
    }
    return out;
}

/** Low noise like a phone line */
function noise(ms, level = 60) {
    const out = new Int16Array(ms * 16);
    for (let i = 0; i < out.length; i++) {
        out[i] = Math.round((Math.random() * 2 - 1) * level);
    }
    return out;
}

/** A connected call without network */
function fakeCall() {
    const call = new EventEmitter();
    call.id = 'c1';
    call.number = '0301234';
    call.state = 'connected';
    call.rtp = new EventEmitter();
    call.rtp.play = async pcm => sleep(Math.min(100, pcm.length / 16));
    call.rtp.stopPlaying = () => undefined;
    call.hangups = 0;
    call.hangup = async () => {
        call.hangups++;
        call.state = 'ended';
        call.emit('end', 'answered');
    };
    call.feed = pcm => {
        for (const f of frames(pcm)) {
            call.rtp.emit('audio', f);
        }
    };
    return call;
}

function message(id, extra = {}) {
    return {
        id,
        time: Number(id),
        number: '0301234',
        name: '',
        seconds: 5,
        text: '',
        summary: '',
        file: `voicemail/${id}.wav`,
        mode: 'record',
        unread: true,
        ...extra,
    };
}

describe('Answering machine: messages', () => {
    it('names the file by local date, time and caller number', () => {
        const t = new Date(2026, 11, 23, 19, 5, 9).getTime();
        assert.equal(messageFile(t, '0170 123/45'), 'voicemail/2026-12-23_19-05-09_017012345.wav');
        assert.equal(messageFile(t, ''), 'voicemail/2026-12-23_19-05-09_anonymous.wav');
        assert.equal(messageFile(t, '**611'), 'voicemail/2026-12-23_19-05-09_611.wav', 'no * on Windows');
    });

    it('adds the newest first and drops the oldest beyond the limit', () => {
        let list = [];
        let removed = [];
        for (const id of ['1', '2', '3']) {
            ({ list, removed } = addMessage(list, message(id), 2));
        }
        assert.deepEqual(
            list.map(m => m.id),
            ['3', '2'],
        );
        assert.deepEqual(
            removed.map(m => m.id),
            ['1'],
        );
    });

    it('removes one message by id, or all', () => {
        const list = [message('1'), message('2')];
        assert.deepEqual(
            removeMessages(list, '1').list.map(m => m.id),
            ['2'],
        );
        assert.equal(removeMessages(list, 'all').removed.length, 2);
        assert.equal(removeMessages(list, '').list.length, 2);
        assert.equal(removeMessages(list, 'x').removed.length, 0);
    });

    it('fills in the text later, a deleted message stays deleted', () => {
        const list = [message('2'), message('1', { unread: false })];
        const next = updateMessage(list, '1', { text: 'Hallo', summary: 'Max' });
        assert.deepEqual([next[1].text, next[1].summary, next[1].unread], ['Hallo', 'Max', false]);
        assert.equal(next[0].text, '');
        assert.deepEqual(updateMessage([message('2')], '1', { text: 'x' }), [message('2')]);
    });

    it('strangers never get the agent of the household', () => {
        assert.equal(strangersAgent('pi-agent.1', 'pi-agent.0'), 'pi-agent.1');
        assert.equal(strangersAgent('', 'pi-agent.0'), '');
        assert.equal(strangersAgent(' pi-agent.0 ', 'pi-agent.0'), '');
        assert.equal(strangersAgent('pi-agent.0', ''), '', 'pi-agent.0 is the default of the household');
        assert.equal(strangersAgent(undefined, undefined), '');
    });

    it('reads the list from the state and skips broken entries', () => {
        assert.deepEqual(messagesOf(''), []);
        assert.deepEqual(messagesOf('nonsense'), []);
        assert.deepEqual(messagesOf('{"id":"1"}'), []);
        assert.equal(messagesOf(JSON.stringify([message('1'), null, { x: 1 }])).length, 1);
    });

    it('the beep is about 650 ms', () => {
        const ms = beep().length / 16;
        assert.ok(ms > 600 && ms < 700, `${ms} ms`);
    });
});

describe('Answering machine: recording', () => {
    it('records until the caller is silent and cuts the silence at the end', async () => {
        const call = fakeCall();
        const rec = recordMessage(call, { timers, maxSec: 60, silenceSec: 3 });
        call.feed(new Int16Array([...noise(500), ...tone(300, 2000), ...noise(5000)]));
        const r = await rec;
        assert.ok(r.speechMs >= 2000, `${r.speechMs} ms speech`);
        const ms = r.pcm.length / 16;
        // 0.5 s before, 2 s speech, the VAD pause (1 s) and one second kept
        assert.ok(ms >= 3000 && ms <= 5000, `${ms} ms`);
        assert.equal(call.rtp.listenerCount('audio'), 0);
    });

    it('keeps the message of a quiet caller', async () => {
        const call = fakeCall();
        const quiet = Int16Array.from({ length: 3 * 16_000 }, (_, i) => Math.round(400 * Math.sin(i * 0.35))); // RMS 280
        const pcm = new Int16Array([...noise(500), ...quiet, ...noise(3000)]);
        const rec = recordMessage(call, { timers, maxSec: 60, silenceSec: 2 });
        call.feed(pcm);
        assert.ok((await rec).speechMs >= 2500);
        assert.ok(speechMsOf(pcm) >= 2500);
    });

    it('a click is not a message', async () => {
        const call = fakeCall();
        const pcm = new Int16Array([...noise(500), ...tone(1000, 80), ...noise(3000)]);
        const rec = recordMessage(call, { timers, maxSec: 60, silenceSec: 2 });
        call.feed(pcm);
        assert.ok((await rec).speechMs < MIN_SPEECH_MS);
        assert.ok(speechMsOf(pcm) < MIN_SPEECH_MS);
    });

    it('nothing said: no speech and an empty recording', async () => {
        const call = fakeCall();
        const rec = recordMessage(call, { timers, maxSec: 60, silenceSec: 2 });
        call.feed(noise(3000));
        const r = await rec;
        assert.equal(r.speechMs, 0);
        assert.equal(r.pcm.length, 0);
    });

    it('ends at the longest time, on # and when the caller hangs up', async () => {
        let call = fakeCall();
        let rec = recordMessage(call, { timers, maxSec: 5, silenceSec: 60 });
        call.feed(tone(300, 8000));
        assert.ok((await rec).pcm.length / 16 <= 5100);

        call = fakeCall();
        rec = recordMessage(call, { timers, maxSec: 60, silenceSec: 60 });
        call.feed(tone(300, 1000));
        call.emit('dtmf', '5');
        call.emit('dtmf', '#');
        assert.ok((await rec).speechMs > 0);

        call = fakeCall();
        rec = recordMessage(call, { timers, maxSec: 60, silenceSec: 60 });
        call.feed(tone(300, 1000));
        await call.hangup();
        assert.ok((await rec).speechMs > 0);
    });

    it('collects everything the caller says in a conversation', () => {
        const call = fakeCall();
        const cap = captureAudio(call, 5);
        call.feed(tone(300, 7000));
        const pcm = cap.stop();
        assert.equal(pcm.length, 5 * 16_000);
        call.feed(tone(300, 1000));
        assert.equal(call.rtp.listenerCount('audio'), 0);
    });
});

describe('Answering machine: the agent ends the call', function () {
    this.timeout(10_000);

    async function talk(allowHangup) {
        const call = fakeCall();
        const spoken = [];
        const done = runDialog(
            call,
            {
                timers,
                log,
                speak: async text => {
                    spoken.push(text);
                    return silence(50);
                },
                stt: { transcribe: async () => 'Hier ist Max, bitte ruf zurück.' },
                ask: async () => ({ answer: 'Danke, Max. Auf Wiederhören. [[HANGUP]]' }),
            },
            { language: 'de', conversation: 'voicemail:1', endSilenceMs: 600, idleHangupSec: 2, allowHangup },
        );
        while (!call.rtp.listenerCount('audio')) {
            await sleep(10);
        }
        await sleep(200);
        call.feed(new Int16Array([...noise(200), ...tone(300, 500), ...noise(900)]));
        await done;
        return { call, spoken };
    }

    it('hangs up after an answer that ends with [[HANGUP]]', async () => {
        const { call, spoken } = await talk(true);
        assert.equal(spoken[1], 'Danke, Max. Auf Wiederhören.');
        assert.equal(spoken.length, 2, 'no goodbye of its own');
        assert.equal(call.hangups, 1);
    });

    it('without allowHangup the mark is only removed', async () => {
        const { call, spoken } = await talk(false);
        assert.equal(spoken[1], 'Danke, Max. Auf Wiederhören.');
        assert.ok(spoken.length > 2, 'goes on until the silence ends the call');
        assert.equal(call.hangups, 1);
    });
});

describe('Answering machine against a mock FRITZ!Box', function () {
    this.timeout(20_000);
    let reg;
    let phone;
    let answered;

    beforeEach(async () => {
        answered = [];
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
                rtpPortMin: 41140,
                rtpPortMax: 41159,
                expires: 300,
                nat: 'auto',
                codecs: ['PCMA', 'PCMU'],
                dtmfMode: 'info',
                allowList: '**6*',
                ringSec: 30,
                maxCallSec: 120,
                callsPerHour: 20,
                incomingRules: [{ number: '**611', action: 'voicemail', language: 'de' }],
                incomingDefault: 'voicemail',
                voicemailRingSec: 1,
            },
            timers,
            log,
            audio: { load: async () => tone(440, 300) },
            voicemail: async (call, rule) => {
                answered.push({ call, rule, at: Date.now() });
                await call.rtp.play(tone(440, 300));
                await call.hangup();
            },
        });
        await phone.start();
        await waitFor(() => phone.registered);
    });

    afterEach(async () => {
        await phone?.stop();
        reg?.close();
    });

    it('lets it ring for the ring time, then answers', async () => {
        const start = Date.now();
        const c = reg.callPhone();
        await waitFor(() => c.statuses.includes('180 INVITE'));
        await sleep(500);
        assert.ok(!c.statuses.includes('200 INVITE'), 'not answered yet');
        await waitFor(() => reg.state.byes === 1);
        assert.deepEqual(c.statuses.slice(0, 2), ['180 INVITE', '200 INVITE']);
        assert.equal(answered.length, 1);
        assert.ok(answered[0].at - start >= 900, `${answered[0].at - start} ms`);
        assert.equal(answered[0].rule.language, 'de');
        await waitFor(() => phone.history.length === 1);
        assert.equal(phone.history[0].label, 'voicemail');
        assert.equal(phone.history[0].result, 'answered');
        assert.equal(phone.current, null);
    });

    it('a number without a rule goes to the answering machine of the default', async () => {
        const c = reg.callPhone({ from: '<sip:0301234@fritz.box>' });
        await waitFor(() => reg.state.byes === 1);
        assert.ok(c.statuses.includes('200 INVITE'));
        assert.equal(answered[0].rule.action, 'voicemail');
        assert.equal(answered[0].call.number, '0301234');
    });

    it('another phone answers first (the FRITZ!Box cancels): no answer here', async () => {
        const c = reg.callPhone();
        await waitFor(() => c.statuses.includes('180 INVITE'));
        reg.cancelCall(c);
        await waitFor(() => c.statuses.includes('487 INVITE'));
        await sleep(1300);
        assert.equal(answered.length, 0);
        assert.ok(!c.statuses.includes('200 INVITE'));
        assert.equal(phone.history[0].result, 'missed');
        assert.equal(phone.current, null);
    });

    it('an own call takes the line while it only rings', async () => {
        const c = reg.callPhone();
        await waitFor(() => c.statuses.includes('180 INVITE'));
        const res = await phone.call({ to: '**610', text: 'Alarm' });
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.result, 'answered');
        assert.ok(c.statuses.includes('480 INVITE'), 'left to the other phones');
        await sleep(1200);
        assert.equal(answered.length, 0);
        assert.ok(!c.statuses.includes('200 INVITE'));
        assert.deepEqual(phone.history.map(h => h.result).sort(), ['answered', 'missed']);
        assert.equal(phone.current, null);
    });

    it('once the answering machine talks, the line is busy', async () => {
        reg.callPhone();
        await waitFor(() => answered.length === 1);
        assert.equal((await phone.call({ to: '**610', text: 'Alarm' })).reason, 'BUSY');
        await waitFor(() => phone.history.length === 1);
    });

    it('hanging up during the greeting is a normal end: in the history, no warning', async () => {
        const warnings = [];
        phone.log.warn = m => warnings.push(m);
        try {
            reg.callPhone();
            await waitFor(() => answered.length === 1);
            await phone.hangup();
            await waitFor(() => phone.history.length === 1);
            assert.equal(phone.history[0].label, 'voicemail');
            assert.deepEqual(warnings, []);
            assert.equal(phone.current, null);
        } finally {
            phone.log.warn = () => undefined;
        }
    });

    it('without a handler the call is left to the other phones', async () => {
        await phone.stop();
        phone = new Phone({
            config: { ...phone.config, sipPort: 0 },
            timers,
            log,
            audio: { load: async () => tone(440, 300) },
        });
        await phone.start();
        await waitFor(() => phone.registered);
        const c = reg.callPhone();
        await waitFor(() => c.statuses.length > 0);
        assert.deepEqual(c.statuses, ['480 INVITE']);
    });
});
