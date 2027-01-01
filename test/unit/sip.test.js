'use strict';

const assert = require('node:assert/strict');
const sip = require('../../build/lib/sip/message');
const { parseChallenge, authorize } = require('../../build/lib/sip/digest');
const { answerCodecs, buildSdp, parseSdp, pickCodec } = require('../../build/lib/sip/sdp');
const srtp = require('../../build/lib/srtp');

// the INVITE of the FRITZ!Box 6590 from stage 0 (shortened)
const INVITE = [
    'INVITE sip:iobroker@192.168.0.2:5062 SIP/2.0',
    'Via: SIP/2.0/UDP 192.168.0.1:5060;branch=z9hG4bK1234;rport',
    'From: "Wohnen OG 2" <sip:**611@fritz.box>;tag=ABC',
    'To: <sip:iobroker@fritz.box>',
    'Call-ID: 42@192.168.0.1',
    'CSeq: 7 INVITE',
    'Contact: <sip:**611@192.168.0.1;uri-user=**611>',
    'Session-Expires: 600;refresher=uac',
    'Content-Type: application/sdp',
    'Content-Length: 233',
    '',
    'v=0',
    'o=user 1 1 IN IP4 192.168.0.1',
    's=call',
    'c=IN IP4 192.168.0.1',
    't=0 0',
    'm=audio 7078 RTP/AVP 9 8 0 120 121 101',
    'a=rtpmap:120 PCMA/16000',
    'a=rtpmap:121 PCMU/16000',
    'a=rtpmap:101 telephone-event/8000',
    'a=sendrecv',
    'a=ptime:20',
    '',
].join('\r\n');

describe('SIP messages', () => {
    it('parses a request with its headers and body', () => {
        const m = sip.parse(INVITE);
        assert.ok(m);
        assert.equal(m.method, 'INVITE');
        assert.equal(sip.first(m, 'call-id'), '42@192.168.0.1');
        assert.equal(sip.displayName(sip.first(m, 'from')), 'Wohnen OG 2');
        assert.equal(sip.userOf(sip.uriOf(sip.first(m, 'from'))), '**611');
        assert.equal(sip.param(sip.first(m, 'from'), 'tag'), 'ABC');
        assert.equal(sip.param(sip.first(m, 'via'), 'rport'), '');
        assert.deepEqual(sip.cseqOf(m), { seq: 7, method: 'INVITE' });
        assert.ok(m.body.startsWith('v=0'));
    });

    it('expands compact names and splits a list of Via', () => {
        const m = sip.parse(
            'SIP/2.0 200 OK\r\nv: SIP/2.0/UDP a;branch=1, SIP/2.0/UDP b;branch=2\r\ni: x\r\nl: 0\r\n\r\n',
        );
        assert.ok(m);
        assert.equal(m.status, 200);
        assert.equal(m.headers.via.length, 2);
        assert.equal(sip.first(m, 'call-id'), 'x');
    });

    it('returns null for a keepalive', () => {
        assert.equal(sip.parse('\r\n\r\n'), null);
    });

    it('builds a message with Content-Length', () => {
        const text = sip.build({ method: 'INFO', uri: 'sip:a@b', headers: [['call-id', 'c']], body: 'Signal=1\r\n' });
        assert.match(text, /^INFO sip:a@b SIP\/2\.0\r\nCall-ID: c\r\nContent-Length: 10\r\n\r\nSignal=1\r\n$/);
    });

    it('reads host and port of a URI', () => {
        assert.deepEqual(sip.hostOf('sip:**611@192.168.0.1:5070;transport=udp'), { host: '192.168.0.1', port: 5070 });
        assert.deepEqual(sip.hostOf('sip:fritz.box'), { host: 'fritz.box', port: 5060 });
    });
});

describe('SIP over a stream (TLS)', () => {
    const msg = body =>
        `SIP/2.0 200 OK\r\nVia: SIP/2.0/TLS 1.2.3.4:5061\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

    it('cuts two messages, skips keepalive line breaks and keeps an incomplete rest', () => {
        const one = msg('');
        const two = msg('v=0 äöü');
        const third = msg('0123456789');
        const buf = Buffer.from(`\r\n\r\n${one}\r\n${two}${third.slice(0, third.length - 3)}`);
        const { messages, rest } = sip.splitStream(buf);
        assert.equal(messages.length, 2);
        assert.equal(messages[0].toString(), one);
        assert.equal(sip.parse(messages[1]).body, 'v=0 äöü');
        assert.equal(rest.toString(), third.slice(0, third.length - 3));
        const done = sip.splitStream(Buffer.concat([rest, Buffer.from('789')]));
        assert.equal(done.messages.length, 1);
        assert.equal(done.rest.length, 0);
    });

    it('waits for the end of the header and reads the compact form "l:"', () => {
        assert.equal(sip.splitStream(Buffer.from('SIP/2.0 200 OK\r\nl: 2')).messages.length, 0);
        const { messages, rest } = sip.splitStream(Buffer.from('OPTIONS sip:a@b SIP/2.0\r\nl: 2\r\n\r\nab'));
        assert.equal(messages.length, 1);
        assert.equal(rest.length, 0);
    });
});

describe('SRTP', () => {
    const rtp = (seq, payload) => {
        const h = Buffer.alloc(12);
        h[0] = 0x80;
        h[1] = 8;
        h.writeUInt16BE(seq, 2);
        h.writeUInt32BE(1234 * seq, 4);
        h.writeUInt32BE(0xcafebabe, 8);
        return Buffer.concat([h, payload]);
    };
    const key = { tag: 1, suite: 'AES_CM_128_HMAC_SHA1_80', keySalt: srtp.newKeySalt() };

    it('derives the session keys of RFC 3711 B.3', () => {
        const keySalt = Buffer.from('E1F97A0D3E018BE0D64FA32C06DE41390EC675AD498AFEEBB6960B3AABE6', 'hex');
        const ctx = new srtp.SrtpContext({ tag: 1, suite: 'AES_CM_128_HMAC_SHA1_80', keySalt });
        assert.equal(ctx.key.toString('hex'), 'c61e7a93744f39ee10734afe3ff7a087');
        assert.equal(ctx.salt.toString('hex'), '30cbbc08863d8c85d49db34a9ae1');
        assert.equal(ctx.auth.toString('hex'), 'cebe321f6ff7716b6fd4ab49af256a156d38baa4');
    });

    it('encrypts, authenticates and decrypts, also across the wrap of the sequence number', () => {
        const tx = new srtp.SrtpContext(key);
        const rx = new srtp.SrtpContext(key);
        for (const seq of [65533, 65534, 65535, 0, 1, 2]) {
            const plain = rtp(seq, Buffer.from(`audio ${seq}`));
            const sealed = tx.protect(plain);
            assert.equal(sealed.length, plain.length + 10);
            assert.notDeepEqual(sealed.subarray(12, plain.length), plain.subarray(12));
            assert.deepEqual(rx.unprotect(sealed), plain);
        }
    });

    it('drops a changed packet and a packet with another key', () => {
        const sealed = new srtp.SrtpContext(key).protect(rtp(7, Buffer.from('hello')));
        const changed = Buffer.from(sealed);
        changed[13] ^= 1;
        assert.equal(new srtp.SrtpContext(key).unprotect(changed), null);
        const other = { ...key, keySalt: srtp.newKeySalt() };
        assert.equal(new srtp.SrtpContext(other).unprotect(sealed), null);
    });

    it('offers RTP/SAVP with a=crypto and reads it back', () => {
        const line = srtp.cryptoLine(key);
        const sdp = buildSdp({ address: '1.2.3.4', port: 4000, codecs: ['PCMA'], crypto: line });
        assert.match(sdp, /m=audio 4000 RTP\/SAVP 8/);
        const media = parseSdp(sdp);
        assert.equal(media.proto, 'RTP/SAVP');
        const back = srtp.parseCrypto(media.crypto[0]);
        assert.equal(back.suite, 'AES_CM_128_HMAC_SHA1_80');
        assert.deepEqual(back.keySalt, key.keySalt);
        assert.equal(srtp.parseCrypto('1 AES_256_CM_HMAC_SHA1_80 inline:AAAA'), null);
        assert.equal(parseSdp(buildSdp({ address: '1.2.3.4', port: 4000, codecs: ['PCMA'] })).proto, 'RTP/AVP');
    });
});

describe('Digest', () => {
    it('matches the example of RFC 2617 (qop=auth)', () => {
        const ch = parseChallenge(
            'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
        );
        assert.ok(ch);
        const h = authorize(ch, {
            username: 'Mufasa',
            password: 'Circle Of Life',
            method: 'GET',
            uri: '/dir/index.html',
            nc: 1,
            cnonce: '0a4f113b',
        });
        assert.match(h, /response="6629fae49393a05397450978507c4ef1"/);
        assert.match(h, /qop=auth, nc=00000001, cnonce="0a4f113b"/);
        assert.match(h, /opaque="5ccc069c403ebaf9f0171e9517f40e41"/);
    });

    it('answers the FRITZ!Box challenge without qop', () => {
        const ch = parseChallenge('Digest realm="fritz.box", nonce="ABCD"');
        assert.ok(ch);
        const h = authorize(ch, { username: 'u', password: 'p', method: 'REGISTER', uri: 'sip:fritz.box' });
        assert.doesNotMatch(h, /qop/);
        // MD5(MD5(u:fritz.box:p):ABCD:MD5(REGISTER:sip:fritz.box))
        const md5 = s => require('node:crypto').createHash('md5').update(s).digest('hex');
        const expected = md5(`${md5('u:fritz.box:p')}:ABCD:${md5('REGISTER:sip:fritz.box')}`);
        assert.match(h, new RegExp(`response="${expected}"`));
    });

    it('refuses a non-Digest challenge', () => {
        assert.equal(parseChallenge('Basic realm="x"'), null);
    });
});

describe('SDP', () => {
    it('reads the offer of the FRITZ!Box and picks PCMA', () => {
        const m = /** @type {any} */ (sip.parse(INVITE));
        const media = parseSdp(m.body);
        assert.ok(media);
        assert.equal(media.address, '192.168.0.1');
        assert.equal(media.port, 7078);
        assert.equal(media.telephoneEvent, 101);
        // G.722 (9) and the 16 kHz G.711 variants are skipped
        assert.deepEqual(pickCodec(media, ['PCMA', 'PCMU']), { name: 'PCMA', pt: 8 });
        assert.deepEqual(pickCodec(media, ['PCMU']), { name: 'PCMU', pt: 0 });
    });

    it('builds an offer that parses again', () => {
        const sdp = buildSdp({ address: '10.0.0.2', port: 40002, codecs: ['PCMA', 'PCMU'], telephoneEvent: 101 });
        assert.match(sdp, /m=audio 40002 RTP\/AVP 8 0 101/);
        const media = parseSdp(sdp);
        assert.ok(media);
        assert.equal(media.telephoneEvent, 101);
        assert.equal(media.direction, 'sendrecv');
    });
});

describe('SDP with G.722', () => {
    it('offers it with the clock 8000, and answers with the chosen codec first and only with offered ones', () => {
        const offer = buildSdp({ address: '1.2.3.4', port: 4000, codecs: ['G722', 'PCMA', 'PCMU'] });
        assert.match(offer, /m=audio 4000 RTP\/AVP 9 8 0\r\n/);
        assert.match(offer, /a=rtpmap:9 G722\/8000/);
        const media = parseSdp(offer);
        assert.deepEqual(pickCodec(media, ['PCMA', 'G722']), { name: 'G722', pt: 9 });
        assert.deepEqual(pickCodec(media, ['PCMA', 'PCMU']), { name: 'PCMA', pt: 8 }, 'not without the setting');
        const narrow = parseSdp(buildSdp({ address: '1.2.3.4', port: 4000, codecs: ['PCMU', 'PCMA'] }));
        assert.deepEqual(answerCodecs(narrow, ['G722', 'PCMA', 'PCMU'], 'PCMU'), ['PCMU', 'PCMA']);
    });
});

describe('RTP events', () => {
    it('takes events on the payload type of our SDP as well as on the one of the offer', async () => {
        const dgram = require('node:dgram');
        const { RtpSession } = require('../../build/lib/rtp');
        const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
        const rtp = new RtpSession({
            localIp: '127.0.0.1',
            portMin: 41300,
            portMax: 41319,
            timers: { setTimeout, clearTimeout, setInterval, clearInterval },
            log,
        });
        await rtp.open();
        const peer = dgram.createSocket('udp4');
        await new Promise(r => peer.bind(0, '127.0.0.1', r));
        rtp.localEventPt = 101;
        rtp.start('127.0.0.1', peer.address().port, { name: 'PCMA', pt: 8, rate: 8000 }, 110);
        const digits = [];
        rtp.on('dtmf', d => digits.push(d));
        // the end packet of an event: digit, end bit, duration; once on our type 101, once on the offered 110
        const packet = (pt, ts, digit) => {
            const b = Buffer.alloc(16);
            b[0] = 0x80;
            b[1] = pt;
            b.writeUInt16BE(1, 2);
            b.writeUInt32BE(ts, 4);
            b.writeUInt32BE(0x1234, 8);
            b[12] = digit;
            b[13] = 0x80 | 10;
            b.writeUInt16BE(800, 14);
            return b;
        };
        peer.send(packet(101, 1000, 5), rtp.port, '127.0.0.1');
        peer.send(packet(110, 2000, 3), rtp.port, '127.0.0.1');
        await new Promise(r => setTimeout(r, 200));
        assert.deepEqual(digits, ['5', '3']);
        rtp.close();
        peer.close();
    });
});
