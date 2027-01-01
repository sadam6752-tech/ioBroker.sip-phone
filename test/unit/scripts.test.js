'use strict';

const assert = require('node:assert/strict');
const { scriptChoices } = require('../../build/lib/scripts');

const TRIGGER = "on({ id: 'sip-phone.0.call.incoming', change: 'any', ack: true }, async (obj) => {});";

const script = (name, enabled = true) => ({
    type: 'script',
    common: { name, enabled, expert: true, source: `/* SOURCE_MARKER */ ${TRIGGER}` },
    native: {},
});
const byId = choices => Object.fromEntries(choices.map(({ value, label }) => [value, label]));

describe('Scripts to choose from in the rules for incoming calls', () => {
    it('starts with the empty entry: all scripts with the trigger', () => {
        const choices = scriptChoices({}, undefined);
        assert.equal(choices.length, 1);
        assert.equal(choices[0].value, '');
        assert.equal(choices[0].label.en, 'all scripts with "when a call comes in"');
    });

    it('shows folder and name, sorted, never as a plain text that admin would translate', () => {
        assert.deepEqual(
            scriptChoices(
                {
                    'script.js.Root': script('Root'),
                    'script.js.Phone.Night.Menu_2': script('Menu 2'),
                    'script.js.Phone.Menu': script('Menu'),
                },
                [],
            ).slice(1),
            [
                { value: 'script.js.Phone.Menu', label: { en: 'Phone / Menu' } },
                { value: 'script.js.Phone.Night.Menu_2', label: { en: 'Phone / Night / Menu 2' } },
                { value: 'script.js.Root', label: { en: 'Root' } },
            ],
        );
    });

    it('leaves out the scripts without the trigger, unless a rule names one', () => {
        const withSource = source => ({ ...script('X'), common: { name: 'X', enabled: true, source } });
        const scripts = {
            'script.js.Trigger': withSource(TRIGGER),
            'script.js.Variable': withSource('on(`${phone}.call.incoming`, obj => {});'),
            'script.js.Regex': withSource('on(/^sip-phone\\.\\d\\.call\\.incoming$/, obj => {});'),
            'script.js.Other': withSource("on('sip-phone.0.call.state', obj => {});"),
            'script.js.Empty': withSource(''),
            'script.js.Saved': withSource(''),
        };
        assert.deepEqual(
            scriptChoices(scripts, [{ script: 'script.js.Saved' }])
                .map(({ value }) => value)
                .sort(),
            ['', 'script.js.Regex', 'script.js.Saved', 'script.js.Trigger', 'script.js.Variable'],
        );
    });

    it('takes the end of the ID when the script has no name as text', () => {
        const labels = byId(
            scriptChoices({ 'script.js.A.One': script(''), 'script.js.A.Two': script({ en: 'x' }) }, []),
        );
        assert.equal(labels['script.js.A.One'].en, 'A / One');
        assert.equal(labels['script.js.A.Two'].en, 'A / Two');
    });

    it('marks stopped scripts', () => {
        const label = byId(scriptChoices({ 'script.js.Phone.Menu': script('Menu', false) }, []))[
            'script.js.Phone.Menu'
        ];
        assert.equal(label.en, 'Phone / Menu (stopped)');
        assert.equal(label.de, 'Phone / Menu (gestoppt)');
    });

    it('keeps a deleted script of a saved rule, once', () => {
        const rules = [{ script: 'script.js.Gone' }, { script: ' script.js.Gone ' }, { script: '' }, {}, null];
        const choices = scriptChoices({}, rules).slice(1);
        assert.equal(choices.length, 1);
        assert.equal(choices[0].value, 'script.js.Gone');
        assert.equal(choices[0].label.en, 'script.js.Gone (does not exist)');
    });

    it('leaves out global scripts and folders, unless a rule names the global script', () => {
        const objects = {
            'script.js.global.Helpers': script('Helpers'),
            'script.js.Phone': { type: 'channel', common: { name: 'Phone' }, native: {} },
        };
        assert.equal(scriptChoices(objects, []).length, 1);
        assert.deepEqual(scriptChoices(objects, [{ script: 'script.js.global.Helpers' }]).slice(1), [
            { value: 'script.js.global.Helpers', label: { en: 'global / Helpers' } },
        ]);
    });

    it('marks a stopped global script of a rule and survives a script without common', () => {
        const choices = scriptChoices(
            { 'script.js.global.Helpers': script('Helpers', false), 'script.js.Broken': { type: 'script' } },
            [{ script: 'script.js.global.Helpers' }, { script: 'script.js.Broken' }],
        );
        assert.deepEqual(
            choices.slice(1).map(({ label }) => label.en),
            ['Broken (stopped)', 'global / Helpers (stopped)'],
        );
    });

    it('has every label in all languages of the admin', () => {
        const languages = ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'ru', 'uk', 'zh-cn'];
        const choices = scriptChoices({ 'script.js.A': script('A', false) }, [{ script: 'script.js.B' }]);
        assert.equal(choices.length, 3);
        for (const { label } of choices) {
            assert.deepEqual(Object.keys(label).sort(), languages);
        }
    });

    it('never contains the source', () => {
        const choices = scriptChoices({ 'script.js.A': script('A'), 'script.js.B': script('B', false) }, []);
        assert.ok(!JSON.stringify(choices).includes('SOURCE_MARKER'));
    });
});
