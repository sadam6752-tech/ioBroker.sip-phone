'use strict';

const assert = require('node:assert/strict');
const { contactsOf, rulesOf } = require('../../build/lib/rules');
const { matchRule } = require('../../build/lib/phone');

describe('Rules for incoming calls from the settings', () => {
    it('keeps every column of the table', () => {
        assert.deepEqual(
            rulesOf([
                {
                    number: ' **611 ',
                    action: 'script',
                    script: ' script.js.Telefon.Menu ',
                    language: 'de',
                    greeting: ' Hallo ',
                    pin: false,
                },
            ]),
            [
                {
                    number: '**611',
                    action: 'script',
                    script: 'script.js.Telefon.Menu',
                    language: 'de',
                    greeting: 'Hallo',
                    pin: false,
                },
            ],
        );
    });

    it('asks for the PIN by default and drops rows without number or with an unknown action', () => {
        const rules = rulesOf([
            { number: '*', action: 'agent' },
            { number: ' ', action: 'agent' },
            { number: '1', action: 'x' },
            null,
        ]);
        assert.equal(rules.length, 1);
        assert.equal(rules[0].pin, true);
        assert.equal(rules[0].script, '');
        assert.deepEqual(rulesOf(undefined), []);
    });

    it('skips a rule that is switched off, the next one takes the call', () => {
        const rules = rulesOf([
            { active: false, number: '**610', action: 'reject' },
            { active: true, number: '**610', action: 'agent' },
            { number: '*', action: 'voicemail' },
        ]);
        assert.deepEqual(
            rules.map(r => r.action),
            ['agent', 'voicemail'],
        );
        assert.equal(matchRule('**610', rules).action, 'agent');
        assert.deepEqual(rulesOf([{ active: false, number: '*', action: 'agent' }]), []);
    });
});

describe('Contacts from the settings', () => {
    it('keeps the active rows and those saved before the column existed', () => {
        const contacts = contactsOf([
            { active: false, name: 'Off', number: '**1' },
            { active: true, name: ' Alex ', number: '**2', language: 'RU', confirm: false },
            { name: 'Old', number: '**3' },
            { name: '', number: '**4' },
            { name: 'No number' },
        ]);
        assert.deepEqual(contacts, [
            { name: 'Alex', number: '**2', language: 'ru', confirm: false },
            { name: 'Old', number: '**3', language: '', confirm: true },
        ]);
        assert.deepEqual(contactsOf(undefined), []);
    });
});
