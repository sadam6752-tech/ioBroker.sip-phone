/*
 * One call, outgoing or incoming. Outgoing: INVITE with an SDP offer, ringing, CANCEL when nobody answers, ACK.
 * Incoming: 180 Ringing, 200 OK with the SDP answer (sent again until the ACK comes), CANCEL of the caller.
 * Both: the RTP stream, DTMF in both directions (SIP INFO application/dtmf-relay, what the FRITZ!Box sends, and RFC 4733; received
 * also as tones in the audio),
 * re-INVITE/UPDATE of a session timer, and BYE from either side.
 */

import { EventEmitter } from 'node:events';
import * as sip from './sip/message';
import { answerCodecs, buildSdp, parseSdp, pickCodec, type CodecName, type MediaInfo } from './sip/sdp';
import { KeyFilter } from './audio/dtmf';
import { RtpSession } from './rtp';
import { cryptoLine, newKeySalt, parseCrypto, SrtpContext, type SrtpCrypto } from './srtp';
import { T1, TIMEOUT, type Reply, type SipUA } from './sip/ua';
import type { Logger, Timers } from './types';

const EVENT_PT = 101;

export type CallState = 'dialing' | 'ringing' | 'connected' | 'ended';
export type CallResult =
    'answered' | 'confirmed' | 'busy' | 'no-answer' | 'rejected' | 'cancelled' | 'missed' | 'failed';
export type DtmfMode = 'info' | 'rfc2833';

export interface CallOptions {
    ua: SipUA;
    number: string;
    codecs: CodecName[];
    dtmfMode: DtmfMode;
    /** Received digits: also recognize tones in the audio */
    dtmfTones?: boolean;
    rtpPortMin: number;
    rtpPortMax: number;
    /** on: the audio is encrypted (SRTP), calls without it are refused; off: SRTP only when the caller offers it */
    srtp?: 'off' | 'on';
    timers: Timers;
    log: Logger;
}

/**
 * The result of a failed INVITE.
 */
export function resultOf(status: number): CallResult {
    if (status === 486 || status === 600) {
        return 'busy';
    }
    if (status === 408 || status === 480 || status === 487) {
        return 'no-answer';
    }
    if (status === 603 || status === 403) {
        return 'rejected';
    }
    return 'failed';
}

/** One call and its dialog. */
export class Call extends EventEmitter {
    private readonly ua: SipUA;
    readonly id = sip.randomId(6);
    callId = `${sip.randomId(12)}@iobroker`;
    readonly number: string;
    name = '';
    direction: 'out' | 'in' = 'out';
    /** Our side and theirs in From/To, without tags (incoming: taken from the INVITE) */
    private localParty = '';
    private remoteParty = '';
    /** Incoming: the INVITE, its reply function and the 200 OK that is sent again until the ACK comes */
    private invite: { req: sip.SipMessage; reply: Reply; offer: MediaInfo | null } | null = null;
    private okText = '';
    private okTimer: unknown = null;
    private okSince = 0;
    state: CallState = 'dialing';
    result: CallResult | '' = '';
    /** Text for the log: why the call ended */
    reason = '';
    codec: CodecName | '' = '';
    private readonly localTag = sip.randomId(6);
    private remoteTag = '';
    private remoteTarget = '';
    /** SRTP: our key in the SDP, and the key of the other side; null = plain RTP */
    private localCrypto: SrtpCrypto | null = null;
    private remoteKey = '';
    /** Transport in our SDP: as offered (best effort SRTP stays RTP/AVP), RTP/SAVP for our own offer */
    private mediaProto = '';
    /** Route set of the dialog from Record-Route (RFC 3261 12.1): the proxies that stay in the path */
    private routeSet: string[] = [];
    private cseq = Math.floor(Math.random() * 1000) + 1;
    readonly startedAt = Date.now();
    connectedAt = 0;
    endedAt = 0;
    /** Digits received in this call, without the digits of a PIN entry */
    dtmf = '';
    /** While true (a PIN is typed) the digits still reach the listeners but are not kept in dtmf */
    secretDigits = false;
    private readonly keys = new KeyFilter();
    private inviteBranch = '';
    private inviteCseq = 0;
    private inviteUri = '';
    /** Codecs of our answer; null = our own offer */
    private answered: CodecName[] | null = null;
    private sdpVersion = Math.floor(Date.now() / 1000);
    rtp: RtpSession | null = null;
    private cancelRequested = false;
    /** Result to report for a call given up while ringing */
    private cancelResult: CallResult = 'cancelled';
    private byeSent = false;
    /** Resolves with the result when the call has ended */
    readonly ended: Promise<CallResult>;

    constructor(private readonly opts: CallOptions) {
        super();
        this.ua = opts.ua;
        this.number = opts.number;
        this.ended = new Promise(resolve => this.once('end', (r: CallResult) => resolve(r)));
    }

    /** Seconds since the call was answered */
    get seconds(): number {
        if (!this.connectedAt) {
            return 0;
        }
        return Math.round(((this.endedAt || Date.now()) - this.connectedAt) / 1000);
    }

    private fromValue(): string {
        return `${this.localParty || this.ua.fromValue()};tag=${this.localTag}`;
    }

    /** Their To value (with tag inside the dialog) */
    private toValue(): string {
        const to = this.remoteParty || `<${this.inviteUri}>`;
        return this.remoteTag ? `${to};tag=${this.remoteTag}` : to;
    }

    /**
     * An incoming call from an INVITE of the registrar; it rings (180) until answer() or reject().
     */
    static incoming(opts: CallOptions, req: sip.SipMessage, reply: Reply): Call {
        const call = new Call(opts);
        const from = sip.first(req, 'from');
        call.direction = 'in';
        call.callId = sip.first(req, 'call-id');
        call.name = sip.displayName(from);
        call.remoteTag = sip.param(from, 'tag') || '';
        call.remoteParty = withoutTag(from);
        call.localParty = withoutTag(sip.first(req, 'to'));
        call.remoteTarget = sip.uriOf(sip.first(req, 'contact')) || sip.uriOf(from) || '';
        call.routeSet = recordRoutes(req);
        call.invite = { req, reply, offer: parseSdp(req.body) };
        call.state = 'ringing';
        reply(180, 'Ringing', { toTag: call.localTag, headers: [['Contact', call.ua.contactValue()]] });
        return call;
    }

    /**
     * Takes an incoming call: opens the RTP port, answers with 200 OK and the SDP, and starts the stream.
     *
     * @returns true when connected
     */
    async answer(): Promise<boolean> {
        const inv = this.invite;
        if (!inv || this.state !== 'ringing') {
            return false;
        }
        const codec = inv.offer ? pickCodec(inv.offer, this.opts.codecs) : null;
        if (!inv.offer || !codec || !inv.offer.port) {
            // no offer in the INVITE (late offer) or no common codec
            this.reject(488, 'Not Acceptable Here', 'failed', 'no common codec');
            return false;
        }
        {
            const req = inv.req;
            const head = ['require', 'supported', 'session-expires', 'allow']
                .map(h => [h, sip.first(req, h)])
                .filter(([, v]) => v)
                .map(([h, v]) => `${h}: ${v}`);
            this.opts.log.debug(`Call from ${this.number}: INVITE ${head.join(', ') || 'without extensions'}`);
            this.opts.log.debug(
                `Call from ${this.number}: formats ${inv.offer.formats.map(f => `${f.pt} ${f.name || '?'}/${f.rate || '?'}`).join(', ')}, telephone-event ${inv.offer.telephoneEvent ?? 'none'}`,
            );
        }
        this.opts.log.debug(
            `Call from ${this.number}: offer ${inv.offer.proto}, ${inv.offer.crypto.length} SRTP key(s)${
                inv.offer.crypto.length ? ` (${inv.offer.crypto.map(c => c.split(' ')[1]).join(', ')})` : ''
            }`,
        );
        this.answered = answerCodecs(inv.offer, this.opts.codecs, codec.name);
        const theirKey = this.offerCrypto(inv.offer);
        if (theirKey === false) {
            this.reject(
                488,
                'Not Acceptable Here',
                'failed',
                /SAVP/i.test(inv.offer.proto) ? 'no supported SRTP key' : 'SRTP required, the call is not encrypted',
            );
            return false;
        }
        if (theirKey) {
            // the answer carries the tag and suite of the chosen offer with our own key
            this.localCrypto = { tag: theirKey.tag, suite: theirKey.suite, keySalt: newKeySalt() };
            this.mediaProto = inv.offer.proto;
        }
        const rtp = new RtpSession({
            localIp: this.ua.localIp,
            portMin: this.opts.rtpPortMin,
            portMax: this.opts.rtpPortMax,
            dtmfTones: this.opts.dtmfTones,
            timers: this.opts.timers,
            log: this.opts.log,
        });
        rtp.localEventPt = EVENT_PT;
        this.rtp = rtp;
        try {
            await rtp.open();
        } catch (e) {
            this.reject(500, 'Server Internal Error', 'failed', (e as Error).message);
            return false;
        }
        if (this.state !== 'ringing') {
            return false; // the caller hung up meanwhile
        }
        this.listenKeys(rtp);
        const o = {
            toTag: this.localTag,
            headers: [
                ['Contact', this.ua.contactValue()],
                ['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE'],
            ] as sip.HeaderList,
            body: this.localSdp(),
        };
        inv.reply(200, 'OK', o);
        this.okText = this.ua.buildResponse(inv.req, 200, 'OK', o);
        this.okSince = Date.now();
        this.resendOk(T1);
        if (theirKey) {
            this.startSrtp(rtp, theirKey);
        }
        rtp.start(inv.offer.address, inv.offer.port, codec, inv.offer.telephoneEvent);
        this.codec = codec.name;
        this.connectedAt = Date.now();
        this.setState('connected');
        return true;
    }

    /** The 200 OK again (T1, 2 T1 … at most 4 s) until the ACK comes; no ACK in 32 s ends the call. */
    private resendOk(ms: number): void {
        this.okTimer = this.opts.timers.setTimeout(() => {
            this.okTimer = null;
            if (!this.okText || this.state !== 'connected') {
                return;
            }
            if (Date.now() - this.okSince >= TIMEOUT) {
                this.okText = '';
                this.hangup('failed', 'no ACK for the 200 OK').catch((e: Error) =>
                    this.opts.log.debug(`Hangup: ${e.message}`),
                );
                return;
            }
            this.ua.sendRaw(this.okText);
            this.resendOk(Math.min(ms * 2, 8 * T1));
        }, ms);
    }

    /** The ACK of our 200 OK */
    onAck(): void {
        this.okText = '';
        this.opts.timers.clearTimeout(this.okTimer);
        this.okTimer = null;
    }

    /**
     * Refuses an incoming call that rings.
     *
     * @param status - 486 busy, 480 not now (the other phones keep ringing), 603 declined
     */
    reject(status: number, reason: string, result: CallResult = 'rejected', why = ''): void {
        if (!this.invite || this.state !== 'ringing') {
            return;
        }
        this.invite.reply(status, reason, { toTag: this.localTag });
        this.finish(result, why || `${status} ${reason}`);
    }

    private localSdp(): string {
        return buildSdp({
            address: this.ua.contactHost,
            port: this.rtp ? this.rtp.port : 0,
            codecs: this.answered || this.opts.codecs,
            telephoneEvent: EVENT_PT,
            sessionId: this.sdpVersion,
            version: this.sdpVersion,
            crypto: this.localCrypto ? cryptoLine(this.localCrypto) : undefined,
            proto: this.mediaProto || undefined,
        });
    }

    /**
     * SRTP of an incoming offer: the first supported key; with the setting "on" a plain offer is refused.
     *
     * @returns the key of the caller, null for plain RTP, or false when the call must be refused
     */
    private offerCrypto(offer: MediaInfo): SrtpCrypto | null | false {
        // RTP/SAVP, or "best effort" SRTP: RTP/AVP with a=crypto (the answer keeps the transport of the offer)
        for (const line of offer.crypto) {
            const c = parseCrypto(line);
            if (c) {
                return c;
            }
        }
        if (/SAVP/i.test(offer.proto)) {
            return false; // SRTP demanded, but no key we support
        }
        return this.opts.srtp === 'on' ? false : null;
    }

    /** Starts SRTP with our key for sending and theirs for receiving */
    private startSrtp(rtp: RtpSession, remote: SrtpCrypto): void {
        if (!this.localCrypto) {
            return;
        }
        rtp.srtpTx = new SrtpContext(this.localCrypto);
        rtp.srtpRx = new SrtpContext(remote);
        this.remoteKey = remote.keySalt.toString('hex');
        this.opts.log.debug(`Call ${this.number}: audio encrypted (SRTP ${remote.suite})`);
    }

    /**
     * Dials and waits until the call is answered or has failed.
     *
     * @param ringSec - Give up after this long without an answer
     * @returns true when answered
     */
    async dial(ringSec: number): Promise<boolean> {
        this.inviteUri = `sip:${this.number}@${this.ua.registrarHostForUri()}`;
        if (this.opts.srtp === 'on') {
            this.localCrypto = { tag: 1, suite: 'AES_CM_128_HMAC_SHA1_80', keySalt: newKeySalt() };
        }
        const rtp = new RtpSession({
            localIp: this.ua.localIp,
            portMin: this.opts.rtpPortMin,
            portMax: this.opts.rtpPortMax,
            dtmfTones: this.opts.dtmfTones,
            timers: this.opts.timers,
            log: this.opts.log,
        });
        rtp.localEventPt = EVENT_PT;
        this.rtp = rtp;
        try {
            await rtp.open();
        } catch (e) {
            this.finish('failed', (e as Error).message);
            return false;
        }
        this.listenKeys(rtp);
        this.setState('dialing');
        const ringTimer = this.opts.timers.setTimeout(() => {
            if (this.state === 'dialing' || this.state === 'ringing') {
                this.cancel('no-answer');
            }
        }, ringSec * 1000);
        let res: sip.SipMessage;
        try {
            res = await this.ua.requestWithAuth(
                cseq => ({
                    method: 'INVITE',
                    uri: this.inviteUri,
                    from: this.fromValue(),
                    to: this.toValue(),
                    callId: this.callId,
                    cseq,
                    headers: [
                        ['Contact', this.ua.contactValue()],
                        ['Allow', 'INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE'],
                    ],
                    body: this.localSdp(),
                }),
                {
                    nextCseq: () => this.cseq++,
                    onSent: spec => {
                        this.inviteBranch = spec.branch || '';
                        this.inviteCseq = spec.cseq;
                        if (this.cancelRequested) {
                            // the CANCEL came while the credentials were being added: cancel this INVITE too
                            this.opts.timers.setTimeout(() => this.sendCancel(), 200);
                        }
                    },
                    onProvisional: r => this.onProvisional(r),
                },
            );
        } catch (e) {
            this.opts.timers.clearTimeout(ringTimer);
            this.finish(this.cancelRequested ? this.cancelResult : 'failed', (e as Error).message);
            return false;
        }
        this.opts.timers.clearTimeout(ringTimer);
        const status = res.status || 0;
        if (status >= 300) {
            // the reason of the provider (Reason/Warning headers) tells why a call was refused
            const why = [sip.first(res, 'reason'), sip.first(res, 'warning')].filter(Boolean).join(' | ');
            if (why) {
                this.opts.log.info(`Call to ${this.number} refused by the provider: ${why}`);
            }
            this.finish(
                this.cancelRequested && status === 487 ? this.cancelResult : resultOf(status),
                `${status} ${res.reason}`,
            );
            return false;
        }
        this.remoteTag = sip.param(sip.first(res, 'to'), 'tag') || '';
        this.remoteTarget = sip.uriOf(sip.first(res, 'contact')) || this.inviteUri;
        // the caller's route set is the Record-Route of the answer in reverse order
        this.routeSet = recordRoutes(res).reverse();
        this.name = sip.displayName(sip.first(res, 'to')) || this.name;
        this.sendAck(res);
        this.ua.on('invite-2xx-again', this.onRetransmitted2xx);
        if (this.cancelRequested) {
            // answered at the moment the CANCEL left: end it properly
            await this.hangup(this.cancelResult);
            return false;
        }
        const media = parseSdp(res.body);
        const codec = media ? pickCodec(media, this.opts.codecs) : null;
        if (!media || !codec || !media.port) {
            await this.hangup('failed', 'no common codec');
            return false;
        }
        if (this.localCrypto) {
            const local = this.localCrypto;
            const theirs = media.crypto.map(parseCrypto).find(c => c && c.tag === local.tag && c.suite === local.suite);
            if (!theirs) {
                await this.hangup('failed', 'the answer has no SRTP key, the call would not be encrypted');
                return false;
            }
            this.startSrtp(rtp, theirs);
        }
        rtp.start(media.address, media.port, codec, media.telephoneEvent);
        this.codec = codec.name;
        this.connectedAt = Date.now();
        this.setState('connected');
        return true;
    }

    /**
     * A retransmitted 200 OK of the INVITE: send the ACK again
     */
    private readonly onRetransmitted2xx = (res: sip.SipMessage): void => {
        if (sip.first(res, 'call-id') === this.callId) {
            this.sendAck(res);
        }
    };

    private onProvisional(res: sip.SipMessage): void {
        if (res.status === 180 || res.status === 183) {
            this.name = sip.displayName(sip.first(res, 'to')) || this.name;
            if (this.state === 'dialing') {
                this.setState('ringing');
            }
        }
    }

    /**
     * ACK of the 200 OK of the INVITE
     */
    private sendAck(res: sip.SipMessage): void {
        const { seq } = sip.cseqOf(res);
        this.ua.sendStateless({
            method: 'ACK',
            uri: this.remoteTarget,
            from: this.fromValue(),
            to: sip.first(res, 'to'),
            callId: this.callId,
            cseq: seq,
            headers: [...this.routeHeaders(), ['Contact', this.ua.contactValue()]],
        });
    }

    /**
     * Gives up ringing and reports the given result.
     */
    cancel(result: CallResult): void {
        if (this.cancelRequested || this.state === 'connected' || this.state === 'ended') {
            return;
        }
        this.cancelRequested = true;
        this.cancelResult = result;
        this.sendCancel();
    }

    /** Sends CANCEL for the INVITE in flight. */
    private sendCancel(): void {
        if (!this.inviteBranch) {
            return;
        }
        const branch = this.inviteBranch;
        this.ua
            .request({
                method: 'CANCEL',
                uri: this.inviteUri,
                from: this.fromValue(),
                to: `<${this.inviteUri}>`,
                callId: this.callId,
                cseq: this.inviteCseq,
                branch,
            })
            .catch((e: Error) => this.opts.log.debug(`CANCEL: ${e.message}`))
            .finally(() => {
                // no 487 within 32 s: give the INVITE up ourselves
                if (!this.ua.closing) {
                    this.opts.timers.setTimeout(() => this.ua.abandon(branch, 'INVITE'), 32_000);
                }
            });
    }

    /**
     * Ends the call: BYE when connected, CANCEL when ringing.
     *
     * @param result - Result when it is not "answered"
     * @param reason - Text for the log
     */
    async hangup(result?: CallResult, reason = ''): Promise<void> {
        if (this.state === 'ended') {
            return;
        }
        if (this.state !== 'connected' && !this.remoteTag) {
            this.cancel(result || 'cancelled');
            return;
        }
        if (!this.byeSent) {
            this.byeSent = true;
            try {
                await this.inDialog('BYE');
            } catch (e) {
                this.opts.log.debug(`BYE: ${(e as Error).message}`);
            }
        }
        this.finish(result || this.endResult(), reason);
    }

    /** Result of a call that was answered ("confirmed" when the caller already set it) */
    private endResult(): CallResult {
        return this.result || 'answered';
    }

    /** Marks an answered call as confirmed by a digit. */
    confirm(): void {
        this.result = 'confirmed';
    }

    /** Route headers of the dialog (loose routing) */
    private routeHeaders(): sip.HeaderList {
        return this.routeSet.map((r): [string, string] => ['Route', r]);
    }

    /**
     * Sends a request inside the dialog.
     */
    private inDialog(method: string, o: { body?: string; contentType?: string } = {}): Promise<sip.SipMessage> {
        return this.ua.requestWithAuth(
            cseq => ({
                method,
                uri: this.remoteTarget,
                from: this.fromValue(),
                to: this.toValue(),
                callId: this.callId,
                cseq,
                headers: [...this.routeHeaders(), ['Contact', this.ua.contactValue()]],
                body: o.body,
                contentType: o.contentType,
            }),
            { nextCseq: () => this.cseq++ },
        );
    }

    /**
     * Sends digits 0-9 * # A-D: SIP INFO (one request per digit), or RFC 4733 when set so and offered.
     */
    async sendDtmf(digits: string): Promise<void> {
        if (this.state !== 'connected') {
            throw new Error('no call connected');
        }
        const clean = digits.toUpperCase().replace(/[^0-9*#A-D]/g, '');
        if (this.opts.dtmfMode === 'rfc2833' && this.rtp?.sendDtmf(clean)) {
            return;
        }
        for (const d of clean) {
            const res = await this.inDialog('INFO', {
                body: `Signal=${d}\r\nDuration=160\r\n`,
                contentType: 'application/dtmf-relay',
            });
            if (res.status && res.status >= 300) {
                throw new Error(`INFO refused: ${res.status} ${res.reason}`);
            }
        }
    }

    /**
     * A request of the remote inside this dialog.
     */
    onRequest(req: sip.SipMessage, reply: Reply): void {
        const method = req.method;
        if (method === 'BYE') {
            reply(200, 'OK');
            const why = ['reason', 'warning'].map(h => sip.first(req, h)).filter(Boolean);
            this.opts.log.debug(
                `Call ${this.number || 'anonymous'}: BYE from the remote${why.length ? ` (${why.join('; ')})` : ''}`,
            );
            this.finish(this.state === 'connected' ? this.endResult() : 'failed', 'remote hung up');
            return;
        }
        if (method === 'INFO') {
            reply(200, 'OK');
            const type = sip.first(req, 'content-type').toLowerCase();
            const signal = /Signal\s*=\s*([0-9*#A-D]|1[0-6])/i.exec(req.body);
            if (type.startsWith('application/dtmf-relay') && signal) {
                const s = signal[1].toUpperCase();
                this.onKey(s === '10' ? '*' : s === '11' ? '#' : s);
            } else if (type.startsWith('application/dtmf')) {
                const d = req.body.trim().toUpperCase();
                if (/^[0-9*#A-D]$/.test(d)) {
                    this.onKey(d);
                }
            }
            return;
        }
        if (method === 'INVITE' && !sip.param(sip.first(req, 'to'), 'tag')) {
            // not inside the dialog: the same call forked to another registration of this phone (RFC 3261 8.2.2.2,
            // merged request). Answering it would tell the provider "accepted elsewhere" and end the real call.
            this.opts.log.debug(`Call ${this.number || 'anonymous'}: a second INVITE of the same call (fork), 482`);
            reply(482, 'Loop Detected');
            return;
        }
        if (method === 'INVITE' || method === 'UPDATE') {
            // session timer refresh or hold: keep our stream as it is
            const media = parseSdp(req.body);
            if (media && media.port && this.rtp && media.address) {
                const codec = pickCodec(media, this.opts.codecs);
                if (this.localCrypto) {
                    // a new key of the other side (re-keying); ours stays
                    const local = this.localCrypto;
                    const theirs = media.crypto.map(parseCrypto).find(c => c && c.suite === local.suite);
                    if (theirs && theirs.keySalt.toString('hex') !== this.remoteKey) {
                        this.rtp.srtpRx = new SrtpContext(theirs);
                        this.remoteKey = theirs.keySalt.toString('hex');
                    }
                }
                if (codec) {
                    this.rtp.start(media.address, media.port, codec, media.telephoneEvent);
                    this.rtp.remote = { address: media.address, port: media.port };
                    this.rtp.codec = codec;
                    this.codec = codec.name;
                    this.answered = answerCodecs(media, this.opts.codecs, codec.name);
                }
            }
            this.sdpVersion++;
            reply(200, 'OK', {
                headers: [['Contact', this.ua.contactValue()]],
                body: req.body || method === 'INVITE' ? this.localSdp() : '',
                toTag: this.localTag,
            });
            return;
        }
        if (method === 'CANCEL') {
            reply(200, 'OK');
            const reason = sip.first(req, 'reason');
            this.opts.log.debug(
                `Call ${this.number || 'anonymous'}: CANCEL from the remote${reason ? ` (${reason})` : ''}`,
            );
            if (this.invite && this.state === 'ringing') {
                // the caller gave up while it rang
                this.invite.reply(487, 'Request Terminated', { toTag: this.localTag });
                this.finish('missed', 'caller hung up');
            }
            return;
        }
        reply(501, 'Not Implemented');
    }

    /** Listens to the keys of the stream: RFC 4733 events and tones */
    private listenKeys(rtp: RtpSession): void {
        rtp.on('dtmf', (d: string) => this.onKey(d));
        rtp.on('tone', (d: string, since: number) => this.onKey(d, since));
        rtp.on('tone-on', (d: string) => this.keys.toneOn(d, Date.now()));
    }

    /**
     * A key from one of the sources: the same key as signal and as tone counts once.
     *
     * @param digit the key
     * @param toneSince when its tone began; undefined for SIP INFO and RTP events
     */
    private onKey(digit: string, toneSince?: number): void {
        const now = Date.now();
        const counts = toneSince === undefined ? this.keys.signal(digit, now) : this.keys.tone(digit, toneSince, now);
        // without the digit: it may belong to a PIN
        this.opts.log.debug(
            `Call ${this.number || 'anonymous'}: key as ${toneSince === undefined ? 'SIP INFO or RTP event' : 'tone in the audio'}${
                counts ? '' : ', already counted'
            }`,
        );
        if (counts) {
            this.onDigit(digit);
        }
    }

    private onDigit(digit: string): void {
        if (!this.secretDigits) {
            this.dtmf += digit;
        }
        this.emit('dtmf', digit);
    }

    private setState(state: CallState): void {
        this.state = state;
        this.emit('state', state);
    }

    private finish(result: CallResult, reason = ''): void {
        if (this.state === 'ended') {
            return;
        }
        this.result = result;
        this.reason = reason;
        this.endedAt = Date.now();
        this.rtp?.close();
        this.onAck();
        this.ua.removeListener('invite-2xx-again', this.onRetransmitted2xx);
        this.setState('ended');
        this.emit('end', result);
    }
}

/** A From or To value without its tag */
function withoutTag(value: string): string {
    return value.replace(/;\s*tag=[^;>\s]*/i, '').trim();
}

/** The Record-Route entries of a message, one per proxy, in the order of the message */
function recordRoutes(msg: sip.SipMessage): string[] {
    return (msg.headers['record-route'] || [])
        .flatMap(v => v.split(/,(?=\s*<)/))
        .map(v => v.trim())
        .filter(Boolean);
}
