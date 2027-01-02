'use strict';

const assert = require('node:assert/strict');
const { alarmsOf, AlarmWatch, confirmation, fillText, matches } = require('../../build/lib/alarms');
const { RegistrationWatch } = require('../../build/lib/registration-watch');
const { phrasesFor } = require('../../build/lib/speech');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const sleep = ms => new Promise(r => setTimeout(r, ms));

describe('Alarms: the table', () => {
    it('reads rows, leaves out those without a state or anybody to call and those switched off', () => {
        const rows = alarmsOf([
            { state: 'a.0.leak', to: 'Alex, **610' },
            { state: 'a.0.x', to: '' },
            { state: '', to: '**610' },
            { active: false, state: 'a.0.y', to: '**610' },
            { state: 'a.0.t', condition: 'lt', value: 5, to: '**9', confirm: false, priority: false, pauseMin: 0 },
            null,
        ]);
        assert.equal(rows.length, 2);
        assert.deepEqual(rows[0], {
            state: 'a.0.leak',
            condition: 'true',
            value: '',
            holdSec: 0,
            text: '',
            to: ['Alex', '**610'],
            confirm: true,
            confirmKey: '',
            priority: true,
            pauseMin: 5,
        });
        assert.deepEqual([rows[1].value, rows[1].confirm, rows[1].priority, rows[1].pauseMin], ['5', false, false, 0]);
        assert.deepEqual(alarmsOf(undefined), []);
    });

    it('compares booleans, numbers and texts', () => {
        const t = (condition, value, v) => matches({ condition, value }, v);
        for (const v of [true, 1, 'true', 'ON', 5]) {
            assert.ok(t('true', '', v), String(v));
            assert.ok(!t('false', '', v), String(v));
        }
        for (const v of [false, 0, 'false', '']) {
            assert.ok(t('false', '', v), String(v));
        }
        assert.ok(t('eq', '21,5', 21.5) && t('eq', '5', '5.0') && t('eq', 'Open', 'open') && t('eq', 'true', true));
        assert.ok(t('ne', 'closed', 'open') && !t('ne', '5', 5));
        assert.ok(t('gt', '20', 20.1) && !t('gt', '20', 20) && t('lt', '-5', -6));
        assert.ok(!t('gt', '', 5) && !t('lt', 'x', 5) && !t('gt', '1', 'abc'));
        for (const c of ['true', 'false', 'eq', 'ne', 'gt', 'lt']) {
            assert.ok(!t(c, '5', null), `${c} without a value`);
        }
    });

    it('the key that confirms: one digit, or any key', () => {
        const keyOf = confirmKey => alarmsOf([{ state: 's', to: '1', confirmKey }])[0].confirmKey;
        assert.deepEqual(['1', '0', 7, 'any', '', '12', '*', null].map(keyOf), ['1', '0', '7', '', '', '', '', '']);
        assert.deepEqual(confirmation('1', phrasesFor('en')), {
            say: 'Press 1 to confirm.',
            answers: { 1: 'confirmed' },
        });
        for (const language of ['de', 'en', 'ru']) {
            assert.match(confirmation('0', phrasesFor(language)).say, / 0[ .]/);
            assert.deepEqual(confirmation('', phrasesFor(language)), { say: phrasesFor(language).alarmConfirm });
        }
    });

    it('fills name and value, also with a $', () => {
        assert.equal(fillText('{name}: {value} {x}', { name: 'A$&', value: '5' }), 'A$&: 5 {x}');
    });
});

describe('Alarms: the watch', () => {
    const watch = (row, fired) => {
        const w = new AlarmWatch(alarmsOf([{ state: 's', to: '1', pauseMin: 0, ...row }]), {
            timers,
            log,
            fire: (a, v) => fired.push(v),
        });
        return w;
    };

    it('rings when the condition becomes true, not at the start and not while it stays true', () => {
        const fired = [];
        const w = watch({ condition: 'gt', value: 10 }, fired);
        assert.deepEqual(w.states, ['s']);
        w.seed('s', 11);
        w.update('s', 12);
        assert.deepEqual(fired, []);
        w.update('s', 5);
        w.update('s', 15);
        w.update('s', 16);
        w.update('other', 99);
        assert.deepEqual(fired, [15]);
        w.update('s', 5);
        w.update('s', 17);
        assert.deepEqual(fired, [15, 17]);
    });

    it('change: every other value, not the same one again', () => {
        const fired = [];
        const w = watch({ condition: 'change' }, fired);
        w.seed('s', 'a');
        for (const v of ['a', 'b', 'b', null, 'c']) {
            w.update('s', v);
        }
        assert.deepEqual(fired, ['b', 'c']);
    });

    it('waits until the condition lasted long enough', async () => {
        const fired = [];
        const w = watch({ holdSec: 0.05 }, fired);
        w.seed('s', false);
        w.update('s', true);
        w.update('s', false);
        await sleep(80);
        assert.deepEqual(fired, []);
        w.update('s', true);
        w.update('s', true);
        await sleep(80);
        assert.deepEqual(fired, [true]);
    });

    it('within the pause it rings at its end, when the condition still holds', async () => {
        const fired = [];
        const w = watch({ pauseMin: 0.002 }, fired); // 120 ms
        w.update('s', true);
        w.update('s', false);
        w.update('s', true);
        assert.equal(fired.length, 1);
        await sleep(160);
        assert.equal(fired.length, 2);
        w.update('s', false);
        w.update('s', true);
        w.update('s', false);
        await sleep(160);
        assert.equal(fired.length, 2, 'over before the end of the pause');
        w.update('s', true);
        w.update('s', false);
        w.update('s', true);
        w.stop();
        await sleep(160);
        assert.equal(fired.length, 3, 'stopped');
    });
});

describe('Registration lost', () => {
    it('tells a long loss once, and the return; a short one not at all', async () => {
        const got = [];
        const w = new RegistrationWatch({
            timers,
            afterMs: 40,
            lost: (since, error) => got.push(error),
            back: () => got.push('back'),
        });
        w.set(false);
        w.set(true);
        await sleep(60);
        assert.deepEqual(got, []);
        w.set(false, 'timeout');
        w.set(false);
        await sleep(60);
        w.set(false, 'later');
        await sleep(60);
        assert.deepEqual(got, ['timeout']);
        w.set(true);
        w.set(true);
        assert.deepEqual(got, ['timeout', 'back']);
        w.set(false);
        w.stop();
        await sleep(60);
        assert.equal(got.length, 2);
    });
});
