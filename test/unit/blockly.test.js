'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/** The helper functions that the blocks of the voice menus put into a script */
function helpers() {
    const Blockly = { Words: {}, Blocks: {}, JavaScript: { definitions_: {} }, Translate: word => word };
    const file = path.join(__dirname, '../../admin/blockly.js');
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), { Blockly, systemLang: 'en', main: { instances: [], objects: {} } });
    Blockly.JavaScript.sipphone_answer();
    return Blockly.JavaScript.definitions_.sipphone_route;
}

describe('Blockly: voice menus', () => {
    it('a loop that does not look at the key stops after the caller hung up', async () => {
        const logged = [];
        let sent = 0;
        let over = false;
        const script = vm.createContext({
            log: (text, level) => logged.push(level),
            sendTo: (to, command, msg, options, done) => {
                sent++;
                setImmediate(() => done(over ? { error: 'x', reason: 'NOT_FOUND' } : { ok: true, digit: '1' }));
            },
        });
        vm.runInContext(helpers(), script);
        vm.runInContext("sipCall = { id: 'a', adapter: 'sip-phone.0' };", script);
        const ask = () => vm.runInContext("sipRoute({ action: 'digit' })", script);
        for (let i = 0; i < 100; i++) {
            assert.equal((await ask()).digit, '1');
        }
        over = true;
        let rounds = 0;
        void (async () => {
            for (;;) {
                await ask();
                rounds++;
            }
        })();
        await new Promise(r => setTimeout(r, 200));
        assert.deepEqual([rounds, sent, logged], [50, 151, ['warn']]);
        // the next call works, the old loop is not in it
        over = false;
        vm.runInContext("sipCall = { id: 'b', adapter: 'sip-phone.0' };", script);
        assert.equal((await ask()).digit, '1');
        assert.equal(rounds, 50);
    });
});
