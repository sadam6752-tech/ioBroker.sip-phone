'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Vad } = require('../../build/lib/audio/vad');
const { tone, silence } = require('../../build/lib/audio/pcm');
const {
    isYes,
    isNo,
    isGoodbye,
    toWav,
    phrasesFor,
    genderNote,
    withFallback,
    helloFor,
    introFor,
    greetingFor,
} = require('../../build/lib/speech');
const { runDialog } = require('../../build/lib/dialog');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const sleep = ms => new Promise(r => setTimeout(r, ms));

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

describe('VAD', () => {
    it('finds a phrase between pauses and keeps the start', () => {
        const vad = new Vad({ endSilenceMs: 600 });
        const got = [];
        for (const f of frames(new Int16Array([...noise(500), ...tone(300, 800), ...noise(1000)]))) {
            const p = vad.push(f);
            if (p) {
                got.push(p);
            }
        }
        assert.equal(got.length, 1);
        const ms = got[0].length / 16;
        // 800 ms speech + up to 300 ms before + 200 ms of the pause
        assert.ok(ms >= 900 && ms <= 1400, `${ms} ms`);
    });

    it('ignores a click and silence', () => {
        const vad = new Vad();
        for (const f of frames(new Int16Array([...noise(500), ...tone(300, 100), ...noise(1500)]))) {
            assert.equal(vad.push(f), null);
        }
    });

    it('cuts a phrase that does not end', () => {
        const vad = new Vad({ maxPhraseMs: 2000 });
        let got = null;
        for (const f of frames(tone(300, 5000))) {
            got = vad.push(f) || got;
        }
        assert.ok(got && got.length / 16 <= 2000);
    });
});

describe('Words of the phone', () => {
    it('yes and no in several languages, with polite words', () => {
        assert.ok(isYes('Ja, bitte.'));
        assert.ok(isYes('да да'));
        assert.ok(isYes('Yes'));
        assert.ok(!isYes('ja, aber später'));
        assert.ok(isNo('Nein danke'));
        assert.ok(isNo('нет'));
    });

    it('goodbye only as a short phrase', () => {
        assert.ok(isGoodbye('Tschüss!'));
        assert.ok(isGoodbye('Auf Wiederhören'));
        assert.ok(isGoodbye('Okay, auch wiedersehen.')); // heard live 2026-12-11
        assert.ok(isGoodbye('Пока'));
        assert.ok(isGoodbye('Ну всё, до свидания'));
        assert.ok(isGoodbye('Bye bye'));
        assert.ok(!isGoodbye('Wie warm ist es im Wohnzimmer?'));
        assert.ok(!isGoodbye('Schreib meiner Frau tschüss und dass ich später komme, bitte jetzt gleich'));
    });

    it('built-in phrases fall back to English', () => {
        assert.equal(phrasesFor('ru').yes, 'да');
        assert.equal(phrasesFor('xx').greeting, phrasesFor('en').greeting);
        assert.equal(helloFor('ru', 8), 'Доброе утро');
        assert.equal(helloFor('de', 14), 'Guten Tag');
        assert.equal(helloFor('en', 21), 'Good evening');
        assert.equal(helloFor('en', 2), 'Good evening');
        assert.equal(introFor('ru', 'Alex', 19), 'Добрый вечер, Alex, это ioBroker.');
        assert.equal(introFor('de'), phrasesFor('de').callIntro);
        assert.equal(greetingFor('ru', 'Alex'), 'Alex, чем могу помочь?');
        assert.equal(greetingFor('en'), phrasesFor('en').greeting);
    });

    it('writes a WAV file', () => {
        const wav = toWav(new Int16Array(800));
        assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
        assert.equal(wav.readUInt32LE(24), 16_000);
        assert.equal(wav.length, 44 + 1600);
    });
});

/** A connected call without network */
function fakeCall() {
    const call = new EventEmitter();
    call.id = 'c1';
    call.number = '**611';
    call.state = 'connected';
    call.played = [];
    call.rtp = new EventEmitter();
    call.rtp.play = async pcm => {
        call.played.push(pcm.length);
        await sleep(Math.min(200, pcm.length / 16));
    };
    call.rtp.stopPlaying = () => undefined;
    call.hangups = 0;
    call.hangup = async () => {
        call.hangups++;
        call.state = 'ended';
        call.emit('end', 'answered');
    };
    /** Speaks a phrase once the phone listens */
    call.say = async () => {
        while (!call.rtp.listenerCount('audio')) {
            await sleep(10);
        }
        await sleep(200); // after the echo guard
        for (const f of frames(new Int16Array([...noise(200), ...tone(300, 500), ...noise(900)]))) {
            call.rtp.emit('audio', f);
        }
    };
    /** Presses a digit once the phone listens */
    call.press = async digit => {
        while (!call.rtp.listenerCount('audio')) {
            await sleep(10);
        }
        call.emit('dtmf', digit);
    };
    return call;
}

describe('Conversation with the agent', function () {
    this.timeout(15_000);

    it('greets, asks the agent, speaks the answer and ends on goodbye', async () => {
        const call = fakeCall();
        const spoken = [];
        const asked = [];
        const texts = ['Wie warm ist es im Wohnzimmer?', 'Tschüss'];
        const turns = [];
        const done = runDialog(
            call,
            {
                timers,
                log,
                speak: async (text, language) => {
                    spoken.push({ text, language });
                    return silence(100);
                },
                stt: { transcribe: async () => texts.shift() },
                ask: async (text, o) => {
                    asked.push({ text, ...o });
                    return { answer: 'Im Wohnzimmer sind es 21 Grad. [[LISTEN]]', language: 'de' };
                },
                onTurn: t => turns.push(t),
            },
            { language: 'de', conversation: 'phone:**611', endSilenceMs: 600, idleHangupSec: 20 },
        );
        await call.say();
        await call.say();
        await done;
        assert.equal(spoken[0].text, phrasesFor('de').greeting);
        assert.deepEqual(asked, [
            {
                text: 'Wie warm ist es im Wohnzimmer?',
                conversation: 'phone:**611',
                language: 'de',
                requestId: 'c1-1',
            },
        ]);
        assert.equal(spoken[1].text, 'Im Wohnzimmer sind es 21 Grad.');
        assert.equal(spoken.at(-1).text, phrasesFor('de').goodbye);
        assert.equal(call.hangups, 1);
        assert.equal(turns.find(t => t.answer).answer, 'Im Wohnzimmer sind es 21 Grad.');
    });

    it('speaks the answer in the language the agent names', async () => {
        const call = fakeCall();
        const spoken = [];
        const texts = ['Какая температура?', 'пока'];
        const done = runDialog(
            call,
            {
                timers,
                log,
                speak: async (text, language) => {
                    spoken.push({ text, language });
                    return silence(100);
                },
                stt: { transcribe: async () => texts.shift() },
                ask: async () => ({ answer: '21 градус.', language: 'ru' }),
            },
            { language: 'de', conversation: 'x', endSilenceMs: 600, idleHangupSec: 20 },
        );
        await call.say();
        await call.say();
        await done;
        assert.deepEqual(spoken[1], { text: '21 градус.', language: 'ru' });
    });

    it('turns the digit 1 into yes for a question of the agent', async () => {
        const call = fakeCall();
        const asked = [];
        const done = runDialog(
            call,
            {
                timers,
                log,
                speak: async () => silence(100),
                stt: { transcribe: async () => 'Tschüss' },
                ask: async text => {
                    asked.push(text);
                    return { answer: 'Erledigt.' };
                },
            },
            { language: 'de', conversation: 'x', endSilenceMs: 600, idleHangupSec: 20 },
        );
        await call.press('1');
        await call.say();
        await done;
        assert.deepEqual(asked, ['ja']);
    });

    it('says it did not understand an empty recognition, and hangs up after silence', async () => {
        const call = fakeCall();
        const spoken = [];
        const done = runDialog(
            call,
            {
                timers,
                log,
                speak: async text => {
                    spoken.push(text);
                    return silence(100);
                },
                stt: { transcribe: async () => '' },
                ask: async () => assert.fail('no question'),
            },
            { language: 'en', conversation: 'x', endSilenceMs: 600, idleHangupSec: 5 },
        );
        await call.say();
        await done;
        assert.deepEqual(spoken, [phrasesFor('en').greeting, phrasesFor('en').notUnderstood, phrasesFor('en').goodbye]);
        assert.equal(call.hangups, 1);
    });

    it('answers a failure of the agent and goes on', async () => {
        const call = fakeCall();
        const spoken = [];
        const texts = ['Licht an', 'bye'];
        const done = runDialog(
            call,
            {
                timers,
                log,
                speak: async text => {
                    spoken.push(text);
                    return silence(100);
                },
                stt: { transcribe: async () => texts.shift() },
                ask: async () => {
                    throw new Error('pi-agent.0 not running');
                },
            },
            { language: 'en', conversation: 'x', endSilenceMs: 600, idleHangupSec: 20 },
        );
        await call.say();
        await call.say();
        await done;
        assert.equal(spoken[1], phrasesFor('en').failed);
        assert.equal(spoken.at(-1), phrasesFor('en').goodbye);
    });
});

describe('gender of the voice', () => {
    it('tells the agent the grammatical gender only when it is set', () => {
        assert.match(genderNote('female'), /feminine/);
        assert.match(genderNote('female', 'ru'), /я выключила/);
        assert.match(genderNote('male', 'ru'), /я выключил»/);
        assert.match(genderNote('female', 'de'), /wherever the language marks it/);
        assert.match(genderNote('male'), /masculine/);
        assert.equal(genderNote(''), '');
        assert.equal(genderNote('other'), '');
    });
});

describe('fallback speech recognition', () => {
    it('takes the second when the first fails, but not for an empty text', async () => {
        const failed = [];
        const bad = { transcribe: async () => Promise.reject(new Error('HTTP 503')) };
        const empty = { transcribe: async () => '' };
        const local = { transcribe: async () => 'hallo' };
        const t = withFallback(bad, local, e => failed.push(e.message));
        assert.equal(await t.transcribe(new Int16Array(10), 'de'), 'hallo');
        assert.deepEqual(failed, ['HTTP 503']);
        assert.equal(await withFallback(empty, local, () => failed.push('x')).transcribe(new Int16Array(10), 'de'), '');
        assert.equal(failed.length, 1);
    });
});

describe('speech recognition per language', () => {
    const { byLanguage, sttRowsOf, languageKey } = require('../../build/lib/speech');
    const named = name => ({ transcribe: async (pcm, language) => `${name}:${language}` });

    it('chooses the route by the language of the call, others take the default', async () => {
        const chosen = [];
        const t = byLanguage(
            new Map([
                ['ru', named('canary')],
                ['de', named('whisper')],
            ]),
            named('default'),
            (language, routed) => chosen.push(`${language}=${routed}`),
        );
        const pcm = new Int16Array(10);
        assert.equal(await t.transcribe(pcm, 'ru'), 'canary:ru');
        assert.equal(await t.transcribe(pcm, 'de-DE'), 'whisper:de-DE');
        assert.equal(await t.transcribe(pcm, 'en'), 'default:en');
        assert.equal(await t.transcribe(pcm, undefined), 'default:undefined');
        assert.deepEqual(chosen, ['ru=true', 'de=true', 'en=false', '=false']);
    });

    it('a failing route uses the fallback of the settings', async () => {
        const failed = [];
        const bad = { transcribe: async () => Promise.reject(new Error('down')) };
        const t = byLanguage(
            new Map([['ru', withFallback(bad, named('whisper'), e => failed.push(e.message))]]),
            named('default'),
        );
        assert.equal(await t.transcribe(new Int16Array(10), 'ru'), 'whisper:ru');
        assert.deepEqual(failed, ['down']);
    });

    it('takes the speech recognition of the voices table, empty = the settings, first row of a language wins', () => {
        assert.deepEqual(sttRowsOf(undefined), []);
        assert.deepEqual(
            sttRowsOf([
                { language: ' RU ', voice: 'nadine', stt: 'voice' },
                { language: 'de_DE', voice: 'tabitha', stt: 'openai' },
                { language: 'ru', stt: 'openai' },
                { language: 'en', voice: 'sabrina', stt: '' },
                { language: '', stt: 'voice' },
                { language: 'fr', stt: 'magic' },
                { language: 'it' },
            ]),
            [
                { language: 'ru', provider: 'voice' },
                { language: 'de', provider: 'openai' },
            ],
        );
        assert.equal(languageKey('zh-CN'), 'zh');
    });
});

describe('agent PIN', () => {
    const { EventEmitter } = require('node:events');
    const { askPin, pinOf, PinGuard, LOCK_MS, keepPinForAgent } = require('../../build/lib/pin');
    const timers = {
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: t => clearTimeout(t),
    };
    const fakeCall = typed => {
        const call = new EventEmitter();
        call.state = 'connected';
        let n = 0;
        // each prompt: the caller types the next entry
        const say = async () => {
            const entry = typed[n++];
            if (entry === undefined) {
                return;
            }
            setImmediate(() => [...entry].forEach(d => call.emit('dtmf', d)));
        };
        return { call, say };
    };

    it('the agent cannot switch off the PIN, a script can', () => {
        const fromAgent = { to: 'Alex', agent: true, agentPin: false };
        assert.equal(keepPinForAgent(fromAgent, 'system.adapter.pi-agent.0', 'pi-agent.0'), true);
        assert.equal('agentPin' in fromAgent, false);
        const route = { action: 'mailbox', pin: false };
        assert.equal(keepPinForAgent(route, 'system.adapter.pi-agent.0', 'pi-agent.0'), true);
        assert.equal('pin' in route, false);
        assert.equal(keepPinForAgent({ pin: false }, 'system.adapter.javascript.0', 'pi-agent.0'), false);
        const fromScript = { to: 'Alex', agent: true, agentPin: false };
        assert.equal(keepPinForAgent(fromScript, 'system.adapter.javascript.0', 'pi-agent.0'), false);
        assert.equal(fromScript.agentPin, false);
        const withPin = { agentPin: true };
        assert.equal(keepPinForAgent(withPin, 'system.adapter.pi-agent.0', 'pi-agent.0'), false);
        assert.equal(withPin.agentPin, true);
    });

    it('keeps the digits of the PIN, wrong tries too, out of call.dtmf', async () => {
        const { Call } = require('../../build/lib/call');
        const call = new EventEmitter();
        call.state = 'connected';
        call.dtmf = '';
        call.secretDigits = false;
        const press = digits => [...digits].forEach(d => Call.prototype.onDigit.call(call, d));
        const typed = ['1234#', '4711#'];
        let n = 0;
        const say = async () => {
            const entry = typed[n++];
            if (entry !== undefined) {
                setImmediate(() => press(entry));
            }
        };
        press('9');
        const r = await askPin(call, { timers, say }, { pin: '4711', prompt: 'p', wrong: 'w', pauseMs: 30 });
        assert.equal(r, 'ok');
        press('2');
        assert.equal(call.dtmf, '92');
        assert.equal(call.secretDigits, false);
    });

    it('takes only 4 to 12 digits', () => {
        assert.equal(pinOf(''), '');
        assert.equal(pinOf(' 4711 '), '4711');
        assert.equal(pinOf('12a4'), null);
        assert.equal(pinOf('123'), null);
    });

    it('lets the right PIN through, with # or by length, and * starts again', async () => {
        let f = fakeCall(['4711']);
        assert.equal(
            await askPin(f.call, { timers, say: f.say }, { pin: '4711', prompt: 'p', wrong: 'w', pauseMs: 30 }),
            'ok',
        );
        f = fakeCall(['9*4711']);
        assert.equal(
            await askPin(f.call, { timers, say: f.say }, { pin: '4711', prompt: 'p', wrong: 'w', pauseMs: 30 }),
            'ok',
        );
        f = fakeCall(['12#', '4711']);
        let wrong = 0;
        assert.equal(
            await askPin(
                f.call,
                { timers, say: f.say },
                { pin: '4711', prompt: 'p', wrong: 'w', pauseMs: 30, onWrong: () => wrong++ },
            ),
            'ok',
        );
        assert.equal(wrong, 1);
    });

    it('waits for # and does not end at the length of the PIN', async () => {
        const call = new EventEmitter();
        call.state = 'connected';
        const say = async () => {
            setImmediate(() => [...'47115'].forEach(d => call.emit('dtmf', d)));
            setTimeout(() => call.emit('dtmf', '#'), 20);
        };
        let wrong = 0;
        // 4711 is typed first, then a 5: the entry 47115 is wrong although it starts with the PIN
        const r = await askPin(
            call,
            { timers, say },
            { pin: '4711', prompt: 'p', wrong: 'w', pauseMs: 500, onWrong: () => wrong++ },
        );
        assert.equal(r, 'wrong');
        assert.equal(wrong, 3);
    });

    it('a lone # does not use up a try', async () => {
        // the caller types 4 digits and #: the 4th digit ends the entry, the # comes while the next prompt plays
        const call = new EventEmitter();
        call.state = 'connected';
        const typed = ['1111', '2222', '3333'];
        let n = 0;
        const say = async () => {
            if (n > 0) {
                call.emit('dtmf', '#'); // the # of the entry before
            }
            const entry = typed[n++];
            if (entry !== undefined) {
                setImmediate(() => [...entry].forEach(d => call.emit('dtmf', d)));
            }
        };
        let wrong = 0;
        const r = await askPin(
            call,
            { timers, say },
            { pin: '4711', prompt: 'p', wrong: 'w', pauseMs: 30, onWrong: () => wrong++ },
        );
        assert.equal(r, 'wrong');
        assert.equal(wrong, 3);
    });

    it('gives up after three wrong PINs', async () => {
        const f = fakeCall(['1111', '2222', '3333']);
        let wrong = 0;
        const r = await askPin(
            f.call,
            { timers, say: f.say },
            { pin: '4711', prompt: 'p', wrong: 'w', pauseMs: 30, onWrong: () => wrong++ },
        );
        assert.equal(r, 'wrong');
        assert.equal(wrong, 3);
    });

    it('locks a number after 5 wrong PINs and everyone after 10, for an hour', () => {
        let now = 0;
        const g = new PinGuard(() => now);
        for (let i = 0; i < 5; i++) g.failed('0171');
        assert.equal(g.locked('0171'), 'number');
        assert.equal(g.locked('0172'), '');
        for (let i = 0; i < 5; i++) g.failed(`01${i}`);
        assert.equal(g.locked('0172'), 'all');
        now = LOCK_MS + 1;
        assert.equal(g.locked('0171'), '');
    });
});
