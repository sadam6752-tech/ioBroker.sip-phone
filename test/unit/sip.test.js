'use strict';

const assert = require('node:assert/strict');
const sip = require('../../build/lib/sip/message');
const { parseChallenge, authorize } = require('../../build/lib/sip/digest');
const { buildSdp, parseSdp, pickCodec } = require('../../build/lib/sip/sdp');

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
