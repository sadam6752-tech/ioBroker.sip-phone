'use strict';

const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { promises: dns } = require('node:dns');
const { SipUA } = require('../../build/lib/sip/ua');
const sip = require('../../build/lib/sip/message');

const timers = { setTimeout, clearTimeout, setInterval, clearInterval };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A registrar at an own loopback address that answers every REGISTER with one status */
async function server(address, port, status) {
    const sock = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
        sock.once('error', reject);
        sock.bind(port, address, resolve);
    });
    const s = { status, count: 0, port: sock.address().port, close: () => sock.close() };
    sock.on('message', (buf, rinfo) => {
        const req = sip.parse(buf);
        if (!req) {
            return;
        }
        s.count++;
        const copy = ['via', 'from', 'to', 'call-id', 'cseq'].map(h => [h, sip.first(req, h)]);
        const text = sip.build({ status: s.status, reason: 'x', headers: [...copy, ['Expires', '300']], body: '' });
        sock.send(text, rinfo.port, rinfo.address);
    });
    return s;
}

describe('Servers of an online provider', function () {
    this.timeout(10_000);
    const real = { lookup: dns.lookup, resolveSrv: dns.resolveSrv, resolve4: dns.resolve4 };
    let ua;
    let a;
    let b;
    let ip;
    let infos;

    beforeEach(async () => {
        infos = [];
        ip = '127.0.0.1';
        dns.resolveSrv = async () => [];
        dns.resolve4 = async () => [ip];
        dns.lookup = async () => {
            if (!ip) {
                throw new Error('ENOTFOUND');
            }
            return { address: ip, family: 4 };
        };
        a = await server('127.0.0.1', 0, 200);
        b = await server('127.0.0.2', a.port, 200);
        const none = () => undefined;
        ua = new SipUA({
            registrar: '',
            domain: 'sip.example',
            registrarPort: a.port,
            username: 'u',
            password: 'p',
            localAddress: '127.0.0.1',
            keepaliveSec: 0,
            timers,
            log: { debug: none, info: m => infos.push(m), warn: none, error: none },
        });
    });

    afterEach(async () => {
        await ua.stop(100);
        Object.assign(dns, real);
        a.close();
        b.close();
    });

    const until = async f => {
        for (let i = 0; i < 100 && !f(); i++) {
            await sleep(30);
        }
        assert.ok(f());
    };

    it('finds the new address after a failed registration, without a restart', async function () {
        a.status = 503;
        ua.retryDelay = 100;
        await ua.start();
        await until(() => a.count >= 1);
        ip = ''; // the name server is away too: the known server stays
        await until(() => a.count >= 2);
        assert.equal(ua.registrarIp, '127.0.0.1');
        ip = '127.0.0.2';
        await until(() => ua.registered);
        assert.equal(ua.registrarIp, '127.0.0.2');
        assert.ok(b.count >= 1);
        assert.equal(infos.filter(m => m.includes('moved from')).length, 1);
    });

    it('stays at its server while the registration works, but accepts new ones', async () => {
        await ua.start();
        await until(() => ua.registered);
        ip = '127.0.0.2';
        clearTimeout(ua.refreshTimer);
        ua.lookedUpAt = 0; // an hour later
        await ua.registerLoop();
        assert.equal(ua.registrarIp, '127.0.0.1');
        assert.deepEqual([...ua.allowedIps].sort(), ['127.0.0.1', '127.0.0.2']);
        assert.equal(b.count, 0);
    });
});
