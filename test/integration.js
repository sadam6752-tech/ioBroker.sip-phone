const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const { tests } = require('@iobroker/testing');
const { startRegistrar } = require('./helpers/mock-registrar');

/** A speech server with the OpenAI API: 200 ms of silence for every text, the texts in spoken */
async function startSpeech(spoken) {
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', d => (body += d));
        req.on('end', () => {
            spoken.push(JSON.parse(body).input);
            const wav = Buffer.alloc(44 + 6400);
            wav.write('RIFF', 0, 'latin1');
            wav.writeUInt32LE(wav.length - 8, 4);
            wav.write('WAVEfmt ', 8, 'latin1');
            wav.writeUInt32LE(16, 16);
            wav.writeUInt16LE(1, 20);
            wav.writeUInt16LE(1, 22);
            wav.writeUInt32LE(16000, 24);
            wav.writeUInt32LE(32000, 28);
            wav.writeUInt16LE(2, 32);
            wav.writeUInt16LE(16, 34);
            wav.write('data', 36, 'latin1');
            wav.writeUInt32LE(6400, 40);
            res.writeHead(200, { 'content-type': 'audio/wav' });
            res.end(wav);
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return server;
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Registering at a mock FRITZ!Box and calling', getHarness => {
            let harness;
            let reg;
            let speech;
            const spoken = [];

            before(async function () {
                this.timeout(60_000);
                harness = getHarness();
                reg = await startRegistrar({
                    user: 'iobroker',
                    password: 'secret',
                    callee: n => (n === '**620' ? { hangupAfterMs: 1500 } : {}),
                });
                speech = await startSpeech(spoken);
                await harness.objects.setObjectAsync('test.0.leak', {
                    type: 'state',
                    common: { name: 'Cellar', type: 'boolean', role: 'sensor.alarm.flood', read: true, write: false },
                    native: {},
                });
                await harness.states.setStateAsync('test.0.leak', { val: false, ack: true });
                await harness.changeAdapterConfig('sip-phone', {
                    native: {
                        registrar: '127.0.0.1',
                        registrarPort: reg.port,
                        username: 'iobroker',
                        password: 'secret',
                        localAddress: '127.0.0.1',
                        sipPort: 0,
                        allowList: '**6*',
                        ttsProvider: 'openai',
                        ttsUrl: `http://127.0.0.1:${speech.address().port}/v1`,
                        ttsFallback: 'none',
                        notifyInstance: 'test.0', // the harness gets what Telegram would get
                    },
                });
                // changeAdapterConfig makes an object of a table
                const instance = await harness.objects.getObjectAsync('system.adapter.sip-phone.0');
                instance.native.alarms = [
                    { state: 'test.0.leak', condition: 'true', text: '{name} is wet', to: '**620', confirmKey: '1' },
                ];
                await harness.objects.setObjectAsync(instance._id, instance);
                await harness.startAdapterAndWait(true);
                harness.enableSendTo();
            });

            after(async function () {
                this.timeout(30_000);
                reg?.close();
                speech?.close();
                if (!harness) {
                    return;
                }
                const stopped = harness.stopAdapter();
                // js-controller 8 (dev builds from 2026-11-22) obeys sigKill only from the controller of its own host
                const host = (await harness.objects.getObjectAsync('system.adapter.sip-phone.0'))?.common?.host;
                if (host && harness.isAdapterRunning()) {
                    await harness.states.setStateAsync('system.adapter.sip-phone.0.sigKill', {
                        val: -1,
                        ack: false,
                        from: `system.host.${host}`,
                    });
                }
                await stopped;
            });

            const state = async id => (await harness.states.getStateAsync(id))?.val;
            const waitFor = async (id, test, ms = 15_000) => {
                let val;
                for (let i = 0; i < ms / 100; i++) {
                    val = await state(id);
                    if (test(val)) {
                        return val;
                    }
                    await new Promise(r => setTimeout(r, 100));
                }
                assert.fail(`${id} = ${JSON.stringify(val)}`);
            };
            const send = (command, message) =>
                new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error(`${command}: no answer`)), 20_000);
                    harness.sendTo('sip-phone.0', command, message, res => {
                        clearTimeout(timer);
                        resolve(res);
                    });
                });

            it('registers (info.connection) with the encrypted password', async function () {
                this.timeout(20_000);
                await waitFor('sip-phone.0.info.connection', v => v === true);
                await waitFor('sip-phone.0.info.status', v => v === 'registered', 2_000);
            });

            it('answers help and getStatus', async function () {
                this.timeout(30_000);
                const help = await send('help', {});
                assert.equal(typeof help.help, 'string');
                const s = await send('getStatus', {});
                assert.equal(s.registered, true);
            });

            it('calls a number through the message call and records it', async function () {
                this.timeout(30_000);
                const res = await send('call', { to: '**610', wait: true });
                assert.equal(res.result, 'answered', JSON.stringify(res));
                assert.equal(await waitFor('sip-phone.0.call.result', v => v === 'answered'), 'answered');
                const last = JSON.parse(String(await state('sip-phone.0.history.lastCalls')));
                assert.equal(last[0].number, '**610');
            });

            it('refuses an emergency number', async function () {
                this.timeout(30_000);
                const res = await send('call', { to: '112' });
                assert.equal(res.reason, 'NOT_ALLOWED');
            });

            it('an alarm of the table calls, and the messenger is told that nobody confirmed', async function () {
                this.timeout(30_000);
                const calls = () => reg.state.invites.filter(i => i.number === '**620').length;
                assert.equal(calls(), 0, 'no call at the start');
                const notice = new Promise(resolve =>
                    harness.on('stateChange', (id, m) => {
                        if (id === 'messagebox.system.adapter.test.0' && m?.command === 'send') {
                            resolve(m.message.text);
                        }
                    }),
                );
                await harness.states.setStateAsync('test.0.leak', { val: true, ack: true });
                assert.match(String(await notice), /Nobody confirmed.*Cellar is wet/);
                assert.ok(calls() > 0);
                assert.ok(spoken.includes('Cellar is wet. Press 1 to confirm.'), spoken.join(' | '));
            });
        });
    },
});
