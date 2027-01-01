'use strict';

// A small SIP registrar and callee that behaves like the FRITZ!Box of stage 0: Digest MD5 without qop, received and
// rport in Via, 100/180/200 for an INVITE with a PCMA answer, digits by SIP INFO (application/dtmf-relay).

const dgram = require('node:dgram');
const crypto = require('node:crypto');
const sip = require('../../build/lib/sip/message');

const md5 = s => crypto.createHash('md5').update(s).digest('hex');

/**
 * @param {{ user: string, password: string, callee?: (number: string) => Record<string, any> }} opts - Account and
 *   behaviour per called number: { status?: number, digit?: string, ringMs?: number, hangupAfterMs?: number, hd?: boolean }
 */
async function startRegistrar(opts) {
    const sock = dgram.createSocket('udp4');
    await new Promise(r => sock.bind(0, '127.0.0.1', r));
    const port = sock.address().port;
    const rtp = dgram.createSocket('udp4');
    await new Promise(r => rtp.bind(0, '127.0.0.1', r));
    const state = {
        contacts: [],
        registers: 0,
        invites: [],
        acks: 0,
        byes: 0,
        cancels: 0,
        rtpPackets: 0,
        infos: [],
        dialogs: new Map(),
    };
    const nonce = crypto.randomBytes(8).toString('hex');
    let phone = null;
    rtp.on('message', (buf, rinfo) => {
        state.rtpPackets++;
        state.rtpType = buf[1] & 0x7f;
        state.rtpLength = buf.length;
        state.rtpFrom = rinfo;
    });
    let closed = false;
    // a digit or BYE planned for a call that is over must not reach the closed socket
    const send = (text, rinfo) => !closed && sock.send(text, rinfo.port, rinfo.address);
    const respond = (req, rinfo, status, reason, headers = [], body = '') => {
        const via = req.headers.via.map(v =>
            v.includes(';rport') ? v.replace(';rport', `;received=${rinfo.address};rport=${rinfo.port}`) : v,
        );
        send(
            sip.build({
                status,
                reason,
                headers: [
                    ...via.map(v => ['Via', v]),
                    ['From', sip.first(req, 'from')],
                    ['To', sip.first(req, 'to')],
                    ['Call-ID', sip.first(req, 'call-id')],
                    ['CSeq', sip.first(req, 'cseq')],
                    ...headers,
                ],
                body,
            }),
            rinfo,
        );
    };
    const authorized = req => {
        const auth = sip.first(req, 'authorization');
        const m = /response="([0-9a-f]+)"/.exec(auth);
        const uri = /uri="([^"]+)"/.exec(auth);
        if (!m || !uri) {
            return false;
        }
        const ha1 = md5(`${opts.user}:fritz.box:${opts.password}`);
        return m[1] === md5(`${ha1}:${nonce}:${md5(`${req.method}:${uri[1]}`)}`);
    };
    const inDialog = (d, method, extra = [], body = '') => {
        d.cseq++;
        send(
            sip.build({
                method,
                uri: d.contact,
                headers: [
                    ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${sip.newBranch()}`],
                    ['From', d.to],
                    ['To', d.from],
                    ['Call-ID', d.callId],
                    ['CSeq', `${d.cseq} ${method}`],
                    ...extra,
                ],
                body,
            }),
            d.rinfo,
        );
    };
    // calls of the mock to the phone (incoming calls of the phone), by Call-ID
    const outgoing = new Map();
    const onResponse = res => {
        const call = outgoing.get(sip.first(res, 'call-id'));
        if (!call) {
            return;
        }
        const { method } = sip.cseqOf(res);
        call.statuses.push(`${res.status} ${method}`);
        if (method === 'INVITE' && res.status >= 200) {
            call.toTag = sip.param(sip.first(res, 'to'), 'tag');
            call.to = sip.first(res, 'to');
            if (res.status < 300) {
                call.answerSdp = res.body;
                call.contact = sip.uriOf(sip.first(res, 'contact'));
                call.oks++;
            }
            if (call.ack) {
                send(
                    sip.build({
                        method: 'ACK',
                        uri: call.contact || call.uri,
                        headers: [
                            [
                                'Via',
                                `SIP/2.0/UDP 127.0.0.1:${port};branch=${res.status < 300 ? sip.newBranch() : call.branch}`,
                            ],
                            ['From', call.from],
                            ['To', call.to],
                            ['Call-ID', call.callId],
                            ['CSeq', '1 ACK'],
                        ],
                    }),
                    phone,
                );
            }
        }
    };
    sock.on('message', (buf, rinfo) => {
        const req = sip.parse(buf);
        if (!req) {
            return;
        }
        if (req.status) {
            onResponse(req);
            return;
        }
        phone = rinfo;
        if (req.method === 'REGISTER') {
            state.registers++;
            if (!authorized(req)) {
                respond(req, rinfo, 401, 'Unauthorized', [
                    ['WWW-Authenticate', `Digest realm="fritz.box", nonce="${nonce}"`],
                ]);
                return;
            }
            const contact = sip.first(req, 'contact');
            const expires = Number(sip.first(req, 'expires'));
            if (contact === '*') {
                state.contacts = [];
            } else if (expires === 0) {
                state.contacts = state.contacts.filter(c => c !== contact);
            } else if (!state.contacts.includes(contact)) {
                state.contacts.push(contact);
            }
            respond(
                req,
                rinfo,
                200,
                'OK',
                state.contacts.map(c => ['Contact', `${c};expires=${expires}`]),
            );
            return;
        }
        if (req.method === 'INVITE') {
            if (!authorized(req)) {
                respond(req, rinfo, 401, 'Unauthorized', [
                    ['WWW-Authenticate', `Digest realm="fritz.box", nonce="${nonce}"`],
                ]);
                return;
            }
            const number = sip.userOf(req.uri);
            state.invites.push({ number, sdp: req.body });
            const b = (opts.callee && opts.callee(number)) || {};
            const toTag = sip.randomId(4);
            const to = `${sip.first(req, 'to')};tag=${toTag}`;
            const d = {
                callId: sip.first(req, 'call-id'),
                from: sip.first(req, 'from'),
                to: `"Kitchen" ${to}`,
                contact: sip.uriOf(sip.first(req, 'contact')),
                cseq: 100,
                rinfo,
                pending: req,
            };
            state.dialogs.set(d.callId, d);
            respond(req, rinfo, 100, 'Trying');
            setTimeout(() => {
                if (b.status && b.status >= 300) {
                    respond(req, rinfo, b.status, 'Busy Here', []);
                    return;
                }
                respond({ ...req, headers: { ...req.headers, to: [d.to] } }, rinfo, 180, 'Ringing');
                d.timer = setTimeout(() => {
                    d.pending = null;
                    const answer = `v=0\r\no=fb 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio ${rtp.address().port} RTP/AVP ${b.hd ? 9 : 8} 101\r\na=rtpmap:${b.hd ? '9 G722' : '8 PCMA'}/8000\r\na=rtpmap:101 telephone-event/8000\r\n`;
                    respond(
                        { ...req, headers: { ...req.headers, to: [d.to] } },
                        rinfo,
                        200,
                        'OK',
                        [
                            ['Contact', `<sip:${number}@127.0.0.1:${port}>`],
                            ['Content-Type', 'application/sdp'],
                        ],
                        answer,
                    );
                    if (b.digit) {
                        setTimeout(
                            () =>
                                inDialog(
                                    d,
                                    'INFO',
                                    [['Content-Type', 'application/dtmf-relay']],
                                    `Signal=${b.digit}\r\nDuration=100\r\n`,
                                ),
                            b.digitAfterMs || 1500,
                        );
                    }
                    if (b.hangupAfterMs) {
                        setTimeout(() => inDialog(d, 'BYE'), b.hangupAfterMs);
                    }
                }, b.ringMs ?? 100);
            }, 20);
            return;
        }
        if (req.method === 'CANCEL') {
            state.cancels++;
            respond(req, rinfo, 200, 'OK');
            const d = state.dialogs.get(sip.first(req, 'call-id'));
            if (d?.pending) {
                clearTimeout(d.timer);
                respond(d.pending, rinfo, 487, 'Request Terminated');
            }
            return;
        }
        if (req.method === 'ACK') {
            state.acks++;
            return;
        }
        if (req.method === 'BYE') {
            state.byes++;
            respond(req, rinfo, 200, 'OK');
            return;
        }
        if (req.method === 'INFO') {
            state.infos.push(req.body);
            respond(req, rinfo, 200, 'OK');
            return;
        }
        respond(req, rinfo, 200, 'OK');
    });
    return {
        port,
        state,
        rtpPort: () => rtp.address().port,
        /** Sends one RTP packet to the phone (it sends first, so its port is known) */
        sendRtp: packet => rtp.send(packet, state.rtpFrom.port, state.rtpFrom.address),
        /**
         * Calls the phone, like the FRITZ!Box does for an incoming call.
         *
         * @param {{ from?: string, ack?: boolean }} [o] - Caller and whether 200 OK is acknowledged
         */
        callPhone: (o = {}) => {
            const call = {
                callId: `${sip.randomId(8)}@fritz.box`,
                branch: sip.newBranch(),
                from: `${o.from || '"Wohnen" <sip:**611@fritz.box>'};tag=${sip.randomId(4)}`,
                uri: `sip:iobroker@${phone.address}:${phone.port}`,
                statuses: [],
                oks: 0,
                ack: o.ack !== false,
            };
            outgoing.set(call.callId, call);
            call.send = branch => {
                const offer = `v=0\r\no=fb 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio ${rtp.address().port} RTP/AVP 8 0 101\r\na=rtpmap:8 PCMA/8000\r\na=rtpmap:0 PCMU/8000\r\na=rtpmap:101 telephone-event/8000\r\n`;
                send(
                    sip.build({
                        method: 'INVITE',
                        uri: call.uri,
                        headers: [
                            ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${branch}`],
                            ['Max-Forwards', '70'],
                            ['From', call.from],
                            ['To', '<sip:iobroker@fritz.box>'],
                            ['Call-ID', call.callId],
                            ['CSeq', '1 INVITE'],
                            ['Contact', `<sip:fb@127.0.0.1:${port}>`],
                            ['Content-Type', 'application/sdp'],
                        ],
                        body: offer,
                    }),
                    phone,
                );
            };
            const offer = `v=0\r\no=fb 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio ${rtp.address().port} RTP/AVP 8 0 101\r\na=rtpmap:8 PCMA/8000\r\na=rtpmap:0 PCMU/8000\r\na=rtpmap:101 telephone-event/8000\r\n`;
            send(
                sip.build({
                    method: 'INVITE',
                    uri: call.uri,
                    headers: [
                        ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${call.branch}`],
                        ['Max-Forwards', '70'],
                        ['From', call.from],
                        ['To', '<sip:iobroker@fritz.box>'],
                        ['Call-ID', call.callId],
                        ['CSeq', '1 INVITE'],
                        ['Contact', `<sip:fb@127.0.0.1:${port}>`],
                        ['Content-Type', 'application/sdp'],
                    ],
                    body: offer,
                }),
                phone,
            );
            return call;
        },
        /** The same call once more on another branch, as a provider forks it to a second registration */
        forkCall: call => call.send(sip.newBranch()),
        /** The caller gives up while it rings */
        cancelCall: call =>
            send(
                sip.build({
                    method: 'CANCEL',
                    uri: call.uri,
                    headers: [
                        ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${call.branch}`],
                        ['From', call.from],
                        ['To', '<sip:iobroker@fritz.box>'],
                        ['Call-ID', call.callId],
                        ['CSeq', '1 CANCEL'],
                    ],
                }),
                phone,
            ),
        /** The caller presses a key (SIP INFO in the dialog) */
        keyCall: (call, digit) =>
            send(
                sip.build({
                    method: 'INFO',
                    uri: call.contact,
                    headers: [
                        ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${sip.newBranch()}`],
                        ['From', call.from],
                        ['To', call.to],
                        ['Call-ID', call.callId],
                        ['CSeq', `${(call.infoSeq = (call.infoSeq || 1) + 1)} INFO`],
                        ['Content-Type', 'application/dtmf-relay'],
                    ],
                    body: `Signal=${digit}\r\nDuration=100\r\n`,
                }),
                phone,
            ),
        /** The caller hangs up */
        byeCall: call =>
            send(
                sip.build({
                    method: 'BYE',
                    uri: call.contact,
                    headers: [
                        ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${sip.newBranch()}`],
                        ['From', call.from],
                        ['To', call.to],
                        ['Call-ID', call.callId],
                        ['CSeq', '2 BYE'],
                    ],
                }),
                phone,
            ),
        sendOptions: () =>
            phone &&
            send(
                sip.build({
                    method: 'OPTIONS',
                    uri: 'sip:x@127.0.0.1',
                    headers: [
                        ['Via', `SIP/2.0/UDP 127.0.0.1:${port};branch=${sip.newBranch()}`],
                        ['From', '<sip:fb@127.0.0.1>;tag=1'],
                        ['To', '<sip:x@127.0.0.1>'],
                        ['Call-ID', 'opt1'],
                        ['CSeq', '1 OPTIONS'],
                    ],
                }),
                phone,
            ),
        close: () => {
            closed = true;
            sock.close();
            rtp.close();
            for (const d of state.dialogs.values()) {
                clearTimeout(d.timer);
            }
        },
    };
}

module.exports = { startRegistrar };
