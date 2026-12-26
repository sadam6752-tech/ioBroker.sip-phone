'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { announcement, mailboxOffer, runMailbox, spokenTime } = require('../../build/lib/mailbox');
const { runDialog } = require('../../build/lib/dialog');
const { updateMessage } = require('../../build/lib/voicemail');
const { tone, silence } = require('../../build/lib/audio/pcm');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A connected call; what is played takes 30 ms and can be stopped or broken off like the real one */
function fakeCall() {
    const call = new EventEmitter();
    call.id = 'c1';
    call.number = '**610';
    call.state = 'connected';
    call.hangups = 0;
    call.rtp = new EventEmitter();
    let playing = null;
    call.rtp.play = () =>
        call.state === 'connected'
            ? new Promise((resolve, reject) => {
                  playing = { resolve, reject };
                  setTimeout(resolve, 30);
              })
            : Promise.reject(new Error('call ended'));
    call.rtp.stopPlaying = () => playing?.resolve();
    call.end = () => {
        call.state = 'ended';
        playing?.reject(new Error('call ended'));
        call.emit('end', 'answered');
    };
    call.hangup = async () => {
        call.hangups++;
        call.end();
    };
    return call;
}

const at = (h, m, days = 0) => new Date(2026, 11, 24 - days, h, m).getTime();
const NOW = at(12, 0);

function message(id, extra = {}) {
    return { id, time: at(10, 21), number: '01701', name: '', file: `voicemail/${id}.wav`, unread: true, ...extra };
}

/**
 * Runs the mailbox; press: what is typed when a text or a file starts ({'Message 1': '2', 'file 1': '1'}), each
 * entry once; a function does something else.
 */
async function run(list, press = {}, language = 'en', extra = {}) {
    const call = fakeCall();
    const log = [];
    const warnings = [];
    const started = what => {
        log.push(what);
        const hit = Object.keys(press).find(k => what.includes(k));
        if (hit) {
            const act = press[hit];
            delete press[hit];
            setTimeout(() => (typeof act === 'function' ? act(call) : call.emit('dtmf', act)), 10);
        }
    };
    const result = await runMailbox(
        call,
        {
            timers,
            log: { debug: () => undefined, info: () => undefined, warn: m => warnings.push(m), error: () => undefined },
            speak: async text => {
                started(text);
                return silence(10);
            },
            load: async m => {
                if (m.broken) {
                    throw new Error('not found');
                }
                started(`file ${m.id}`);
                return tone(440, 20);
            },
            list: async () => list,
            heard: async id => (list = list.map(m => (m.id === id ? { ...m, unread: false } : m))),
            remove: async id => (list = list.filter(m => m.id !== id)),
            ...(extra.deps || {}),
        },
        { language, keyMs: 40, menuMs: 60, ...extra, deps: undefined },
    );
    return { call, result, log, warnings, list, files: log.filter(l => l.startsWith('file')) };
}

describe('Mailbox: what is said', () => {
    it('today, yesterday or the date, and the time', () => {
        assert.equal(spokenTime(at(10, 5), 'en', NOW), 'today at 10:05');
        assert.equal(spokenTime(at(23, 59, 1), 'de', NOW), 'gestern um 23 Uhr 59');
        assert.equal(spokenTime(at(9, 30, 4), 'de', NOW), 'am 20. Dezember um 9 Uhr 30');
        assert.equal(spokenTime(at(9, 30, 4), 'ru', NOW), '20 декабря в 9:30');
        assert.equal(spokenTime(at(9, 30, 4), 'en', NOW), 'on 20 December at 9:30');
    });

    it('the name of the caller, else the number digit by digit', () => {
        assert.equal(announcement(message('1', { name: 'Max' }), 1, 'en', NOW), 'Message 1, from Max, today at 10:21.');
        assert.match(announcement(message('1', { number: '**611' }), 2, 'en', NOW), /^Message 2, from 6 1 1,/);
        assert.match(announcement(message('1', { number: '' }), 1, 'en', NOW), /from unknown,/);
    });

    it('the offer names the new messages only when there are some', () => {
        assert.equal(mailboxOffer(0, 'en'), 'For the answering machine press 3, for the assistant press 9.');
        assert.match(mailboxOffer(2, 'ru'), /: 2\. Чтобы прослушать автоответчик, нажмите 3, .* нажмите 9\.$/);
    });
});

describe('Mailbox: listening', function () {
    this.timeout(10_000);

    it('plays the new messages, oldest first, marks them as heard and says goodbye', async () => {
        const r = await run([message('3'), message('2', { unread: false }), message('1')]);
        assert.deepEqual(r.files, ['file 1', 'file 3']);
        assert.match(r.log[0], /: 2\.$/);
        assert.equal(r.log.filter(l => l.startsWith('Press 1 to repeat')).length, 1, 'the keys are said once');
        assert.ok(r.list.every(m => !m.unread));
        assert.match(r.log.at(-2), /^No more new messages\. For the old messages press 1/);
        assert.equal(r.result, 'ended');
        assert.equal(r.call.hangups, 1);
        assert.equal(r.call.listenerCount('dtmf') + r.call.listenerCount('end'), 0);
    });

    it('no new messages: says so and offers the agent', async () => {
        const r = await run([], { 'no new messages': '9' });
        assert.equal(r.log.length, 1);
        assert.doesNotMatch(r.log[0], /old messages/);
        assert.equal(r.result, 'agent');
        assert.equal(r.call.hangups, 0);
    });

    it('1 repeats, 2 skips and counts as heard', async () => {
        const r = await run([message('2'), message('1')], { 'file 1': '1', 'file 2': '2' });
        assert.deepEqual(r.files, ['file 1', 'file 1', 'file 2']);
        assert.ok(r.list.every(m => !m.unread));
    });

    it('5 deletes only this message', async () => {
        const r = await run([message('2'), message('1')], { 'file 1': '5' });
        assert.deepEqual(
            r.list.map(m => m.id),
            ['2'],
        );
        assert.ok(r.log.includes('Deleted.'));
        assert.deepEqual(r.files, ['file 1', 'file 2']);
    });

    it('9 during a message goes to the agent, the message stays new', async () => {
        const r = await run([message('1')], { 'file 1': '9' });
        assert.equal(r.result, 'agent');
        assert.equal(r.list[0].unread, true);
        assert.equal(r.call.hangups, 0);
    });

    it('started by a script: the star key goes back, 9 means nothing, no goodbye and no hang up', async () => {
        const r = await run([message('2'), message('1')], { 'file 1': '9', 'file 2': '*' }, 'en', { back: true });
        assert.equal(r.result, 'back');
        assert.deepEqual(r.files, ['file 1', 'file 2']);
        assert.ok(r.log.some(l => l.includes('the star key to go back')));
        assert.ok(!r.log.some(l => l.includes('assistant')));
        assert.equal(r.call.hangups, 0);
        // without a key at the end it goes back to the script too
        const q = await run([message('1', { unread: false })], {}, 'de', { back: true });
        assert.equal(q.result, 'back');
        assert.ok(q.log.some(l => l.includes('Zurück mit der Sterntaste.')));
        assert.ok(!q.log.some(l => l.includes('Wiederhören')));
        assert.equal(q.call.hangups, 0);
    });

    it('started by a script: 3 calls the caller back, then the next message', async () => {
        const called = [];
        const r = await run([message('2', { number: '0171' }), message('1')], { 'file 1': '3' }, 'en', {
            back: true,
            deps: {
                canCall: n => n === '01701',
                callBack: async n => {
                    called.push(n);
                    return 'no-answer';
                },
            },
        });
        assert.deepEqual(called, ['01701']);
        assert.ok(r.log.includes('Nobody answered.'));
        assert.deepEqual(r.files, ['file 1', 'file 2']);
        assert.equal(r.list.find(m => m.id === '1').unread, false);
        // the second caller may not be called back: no key 3 and no hint for it
        assert.ok(!r.log.some(l => l.includes('3 to call back') && r.log.indexOf(l) > r.log.indexOf('file 2')));
    });

    it('hanging up in the middle: the message stays new, no warning', async () => {
        const r = await run([message('2'), message('1')], { 'file 1': call => call.end() });
        assert.equal(r.result, 'ended');
        assert.ok(r.list.every(m => m.unread));
        assert.deepEqual(r.files, ['file 1']);
        assert.deepEqual(r.warnings, []);
    });

    it('1 at the end plays the old messages, newest first', async () => {
        const r = await run([message('2', { unread: false }), message('1', { unread: false })], {
            'no new messages': '1',
        });
        assert.deepEqual(r.files, ['file 2', 'file 1']);
        assert.ok(r.log.some(l => l.startsWith('Those were all messages.')));
    });

    it('a missing file is said and not offered as new again', async () => {
        const r = await run([message('1', { broken: true })]);
        assert.ok(r.log.includes('The recording is not available.'));
        assert.equal(r.list[0].unread, false);
        assert.equal(r.warnings.length, 1);
    });
});

describe('Mailbox: the key in the conversation', function () {
    this.timeout(10_000);

    async function talk(o, act, ask) {
        const call = fakeCall();
        const spoken = [];
        const requests = [];
        const done = runDialog(
            call,
            {
                timers,
                log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
                speak: async text => {
                    spoken.push(text);
                    return silence(20);
                },
                stt: { transcribe: async () => 'How warm is it?' },
                ask: (text, r) => {
                    requests.push(r.requestId);
                    return ask();
                },
            },
            { language: 'en', conversation: 'phone:1', endSilenceMs: 600, idleHangupSec: 1, ...o },
        );
        await act(call, spoken);
        return { call, spoken, requests, result: await done };
    }

    it('leaves during the greeting', async () => {
        const r = await talk({ leaveKey: '3' }, async call => {
            await sleep(310);
            call.emit('dtmf', '3');
        });
        assert.equal(r.result, 'left');
        assert.equal(r.call.hangups, 0);
        assert.equal(r.call.listenerCount('dtmf'), 0);
        assert.equal(r.spoken.length, 1);
    });

    it('leaves while it listens, and while the agent thinks', async () => {
        const listening = await talk({ leaveKey: '3' }, async call => {
            await sleep(600);
            call.emit('dtmf', '3');
        });
        assert.equal(listening.result, 'left');

        const start = Date.now();
        const thinking = await talk(
            { leaveKey: '3', requestPrefix: 'c1-1' },
            async call => {
                await sleep(500);
                call.emit('dtmf', '1'); // yes: a question to the agent
                await sleep(200);
                call.emit('dtmf', '3');
            },
            () => new Promise(() => undefined),
        );
        assert.equal(thinking.result, 'left');
        assert.deepEqual(thinking.requests, ['c1-1-1']);
        assert.ok(Date.now() - start < 3000);
        assert.equal(thinking.spoken.length, 1, 'no late answer');
    });

    it('9 skips the greeting, the agent listens at once and the call goes on', async () => {
        const r = await talk(
            { leaveKey: '3', skipKey: '9' },
            async (call, spoken) => {
                await sleep(310);
                call.emit('dtmf', '9');
                await sleep(200);
                assert.equal(spoken.at(-1), 'I am listening.');
                call.emit('dtmf', '1');
            },
            async () => ({ answer: 'Done.' }),
        );
        assert.deepEqual(r.spoken.slice(1, 3), ['I am listening.', 'Done.']);
        assert.equal(r.requests.length, 1);
    });

    it('9 before the greeting starts, and after it', async () => {
        const early = await talk({ skipKey: '9', greeting: 'Hello' }, async call => {
            await sleep(100);
            call.emit('dtmf', '9');
        });
        assert.equal(early.spoken[0], 'I am listening.');
        const late = await talk({ skipKey: '9', greeting: 'Hello' }, async call => {
            await sleep(600);
            call.emit('dtmf', '9');
        });
        assert.deepEqual(late.spoken.slice(0, 2), ['Hello', 'I am listening.']);
        assert.equal(late.requests.length, 0, 'the key is no question to the agent');
    });

    it('without the leave key 3 means nothing', async () => {
        const r = await talk({}, async call => {
            await sleep(500);
            call.emit('dtmf', '3');
        });
        assert.equal(r.result, 'ended');
        assert.equal(r.call.hangups, 1);
    });
});

it('updateMessage keeps heard messages heard', () => {
    assert.equal(updateMessage([message('1', { unread: false })], '1', { text: 'x' })[0].unread, false);
});
