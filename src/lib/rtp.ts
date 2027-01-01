/*
 * One RTP stream (RFC 3550) for one call: G.711 or G.722 at 20 ms per packet, telephone-event (RFC 4733) in and out.
 * The phone always sends — silence when it has nothing to say — so the NAT mapping and the call stay alive
 * (stage 0: RTP works through UniFi and the FRITZ!Box without port forwarding because we send first).
 *
 * Packets are accepted only from the address the remote SDP named; when they arrive from another port of that
 * address the stream follows them (symmetric RTP).
 */

import * as dgram from 'node:dgram';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DtmfDetector } from './audio/dtmf';
import * as g711 from './audio/g711';
import { G722Decoder, G722Encoder } from './audio/g722';
import { Down2, Up2 } from './audio/resample';
import type { Codec } from './sip/sdp';
import type { SrtpContext } from './srtp';
import type { Logger, Timers } from './types';

/** RTP time of 20 ms: the clock is 8000 for G.711 and for G.722 */
export const FRAME = 160;
/** Samples of 20 ms in the adapter (16 kHz) */
const SAMPLES = 320;
/** A packet at most this many samples back (200 ms) is late; further back the remote started again */
const LATE = FRAME * 10;
/** PCMU, PCMA, G.722 */
const AUDIO_PTS = new Set([0, 8, 9]);
const DTMF_CODES = '0123456789*#ABCD';

export interface RtpOptions {
    localIp: string;
    portMin: number;
    portMax: number;
    /** Look for DTMF tones in the audio (event 'tone' with the key and the time it began, 'tone-on' with the key while it is held) */
    dtmfTones?: boolean;
    timers: Timers;
    log: Logger;
}

interface Queued {
    pcm: Int16Array;
    pos: number;
    resolve: () => void;
    reject: (e: Error) => void;
}

/** The RTP stream of one call. */
export class RtpSession extends EventEmitter {
    private socket: dgram.Socket | null = null;
    port = 0;
    remote = { address: '', port: 0 };
    codec: Codec = { name: 'PCMA', pt: 8 };
    eventPt: number | null = null;
    /** The payload type of telephone-event in our own SDP: the remote sends its events with it (RFC 3264) */
    localEventPt: number | null = null;
    private readonly unknownPt = new Set<number>();
    private readonly ssrc = crypto.randomBytes(4).readUInt32BE(0);
    private seq = crypto.randomBytes(2).readUInt16BE(0);
    private ts = crypto.randomBytes(4).readUInt32BE(0);
    private marker = true;
    /** Set while the last words are spoken: what comes after them is never sent */
    private held: Queued[] | null = null;
    private readonly queue: Queued[] = [];
    /** Live audio of another call (a transfer): sent when nothing else is queued */
    private live: Int16Array = new Int16Array(0);
    private readonly dtmfOut: Array<{ digit: string; sent: number }> = [];
    private timer: unknown = null;
    private started = 0;
    private frames = 0;
    received = 0;
    sent = 0;
    private lastEventTs = -1;
    private eventTs = 0;
    private closed = false;
    /** The codecs and the rate conversion keep a state for the whole stream */
    private readonly g722Out = new G722Encoder();
    private readonly g722In = new G722Decoder();
    private readonly down = new Down2();
    private readonly up = new Up2();
    private readonly toneDown = new Down2();
    /** Finds DTMF tones in the received audio; null = off */
    private readonly tones: DtmfDetector | null;
    /** RTP timestamp that the next audio packet should have */
    private nextTs: number | null = null;
    /** SRTP: our key for sending, theirs for receiving; null = plain RTP */
    srtpTx: SrtpContext | null = null;
    srtpRx: SrtpContext | null = null;
    /** Packets dropped because their SRTP tag did not match */
    badSrtp = 0;

    constructor(private readonly opts: RtpOptions) {
        super();
        this.tones = opts.dtmfTones ? new DtmfDetector() : null;
    }

    /** Binds an even port of the configured range. */
    async open(): Promise<void> {
        const { portMin, portMax, localIp } = this.opts;
        let lastError: Error | null = null;
        const first = portMin + ((portMin & 1) === 1 ? 1 : 0);
        // start at a random even port of the range so two quick calls do not fight for the same one
        const count = Math.max(1, Math.floor((portMax - first) / 2) + 1);
        const offset = crypto.randomInt(count);
        for (let i = 0; i < count; i++) {
            const port = first + ((offset + i) % count) * 2;
            const sock = dgram.createSocket('udp4');
            try {
                await new Promise<void>((resolve, reject) => {
                    sock.once('error', reject);
                    sock.bind(port, localIp, () => {
                        sock.removeListener('error', reject);
                        resolve();
                    });
                });
                this.socket = sock;
                this.port = port;
                sock.on('message', (buf, rinfo) => this.onPacket(buf, rinfo));
                sock.on('error', e => this.opts.log.debug(`RTP socket: ${e.message}`));
                return;
            } catch (e) {
                lastError = e as Error;
                sock.close();
            }
        }
        throw new Error(`no free RTP port in ${portMin}–${portMax}: ${lastError?.message}`);
    }

    /**
     * Sets the remote side and starts sending.
     */
    start(address: string, port: number, codec: Codec, eventPt: number | null): void {
        this.remote = { address, port };
        this.codec = codec;
        this.eventPt = eventPt;
        if (!this.timer && !this.closed) {
            this.started = Date.now();
            this.frames = 0;
            this.tick();
        }
    }

    /** Sends every frame that is due, then sleeps until the next one. */
    private tick(): void {
        this.timer = null;
        if (this.closed) {
            return;
        }
        const due = Math.floor((Date.now() - this.started) / 20) + 1;
        // after a long stall (a busy event loop) skip ahead instead of sending a burst
        if (due - this.frames > 10) {
            this.frames = due - 1;
        }
        while (this.frames < due) {
            this.sendFrame();
            this.frames++;
        }
        const delayMs = Math.max(1, this.started + this.frames * 20 - Date.now());
        this.timer = this.opts.timers.setTimeout(() => this.tick(), delayMs);
    }

    /** Sends one 20 ms packet: a DTMF event, the next piece of audio, or silence. */
    private sendFrame(): void {
        if (this.dtmfOut.length && this.eventPt != null) {
            this.sendDtmfFrame(this.eventPt);
            this.ts = (this.ts + FRAME) >>> 0;
            return;
        }
        const pcm = new Int16Array(SAMPLES);
        const cur = this.queue[0];
        if (!cur && this.live.length) {
            const n = Math.min(SAMPLES, this.live.length);
            pcm.set(this.live.subarray(0, n));
            this.live = this.live.subarray(n);
        }
        if (cur) {
            const n = Math.min(SAMPLES, cur.pcm.length - cur.pos);
            pcm.set(cur.pcm.subarray(cur.pos, cur.pos + n));
            cur.pos += n;
            if (cur.pos >= cur.pcm.length) {
                this.queue.shift();
                cur.resolve();
            }
        }
        this.sendPacket(this.codec.pt, this.encode(pcm), this.ts);
        this.ts = (this.ts + FRAME) >>> 0;
    }

    /**
     * One packet of the current RFC 4733 event: 100 ms tone, three end packets, 40 ms pause.
     */
    private sendDtmfFrame(eventPt: number): void {
        const ev = this.dtmfOut[0];
        if (ev.sent === 0) {
            this.eventTs = this.ts;
            this.marker = true;
        }
        const code = DTMF_CODES.indexOf(ev.digit);
        const step = ev.sent;
        ev.sent++;
        if (step < 5) {
            const dur = (step + 1) * FRAME;
            this.sendPacket(eventPt, Buffer.from([code, 10, (dur >> 8) & 0xff, dur & 0xff]), this.eventTs);
        } else if (step < 8) {
            const dur = 5 * FRAME;
            this.sendPacket(eventPt, Buffer.from([code, 0x80 | 10, (dur >> 8) & 0xff, dur & 0xff]), this.eventTs);
        } else {
            // pause between digits: silence
            this.sendPacket(this.codec.pt, this.encode(new Int16Array(SAMPLES)), this.ts);
            if (step >= 9) {
                this.dtmfOut.shift();
            }
        }
    }

    /** 20 ms of audio for the codec of the call */
    private encode(pcm: Int16Array): Buffer {
        const { name } = this.codec;
        return name === 'G722' ? this.g722Out.encode(pcm) : g711.encode(this.down.push(pcm), name);
    }

    private sendPacket(pt: number, payload: Buffer, ts: number): void {
        if (!this.socket || !this.remote.port) {
            return;
        }
        const head = Buffer.alloc(12);
        head[0] = 0x80;
        head[1] = (this.marker ? 0x80 : 0) | (pt & 0x7f);
        this.marker = false;
        head.writeUInt16BE(this.seq, 2);
        head.writeUInt32BE(ts >>> 0, 4);
        head.writeUInt32BE(this.ssrc, 8);
        this.seq = (this.seq + 1) & 0xffff;
        this.sent++;
        const packet = Buffer.concat([head, payload]);
        const out = this.srtpTx ? this.srtpTx.protect(packet) : packet;
        this.socket.send(out, this.remote.port, this.remote.address, () => undefined);
    }

    /**
     * Plays 16 kHz samples after what is already queued; resolves when the last sample was sent.
     */
    play(pcm: Int16Array): Promise<void> {
        if (this.closed) {
            return Promise.reject(new Error('call ended'));
        }
        return new Promise((resolve, reject) => {
            (this.held || this.queue).push({ pcm, pos: 0, resolve, reject });
        });
    }

    /**
     * The last words of a call: drops what is queued, and nothing that follows (an answer of the agent, a pressed
     * key) replaces them or is heard after them.
     */
    playLast(pcm: Int16Array): Promise<void> {
        this.stopPlaying();
        const said = this.play(pcm);
        this.held ||= [];
        return said;
    }

    /**
     * Live audio of another call (a transfer): at most 200 ms are buffered, older samples are dropped so the delay
     * stays short when the two streams drift apart.
     */
    feed(pcm: Int16Array): void {
        if (this.closed) {
            return;
        }
        const joined = new Int16Array(this.live.length + pcm.length);
        joined.set(this.live);
        joined.set(pcm, this.live.length);
        const max = SAMPLES * 10;
        this.live = joined.length > max ? joined.subarray(joined.length - max) : joined;
    }

    /** Drops what is still queued (the caller pressed a digit during the message). */
    stopPlaying(): void {
        for (const q of (this.held || this.queue).splice(0)) {
            q.resolve();
        }
    }

    /**
     * Sends digits as RFC 4733 events; false when the remote did not offer telephone-event.
     */
    sendDtmf(digits: string): boolean {
        if (this.eventPt == null) {
            return false;
        }
        for (const d of digits.toUpperCase()) {
            if (DTMF_CODES.includes(d)) {
                this.dtmfOut.push({ digit: d, sent: 0 });
            }
        }
        return true;
    }

    private onPacket(packet: Buffer, rinfo: dgram.RemoteInfo): void {
        if (packet.length < 12 || packet[0] >> 6 !== 2 || rinfo.address !== this.remote.address) {
            return;
        }
        let buf = packet;
        if (this.srtpRx) {
            const plain = this.srtpRx.unprotect(packet);
            if (!plain) {
                if (this.badSrtp++ === 0) {
                    this.opts.log.debug('SRTP: a packet with a wrong tag was dropped');
                }
                return;
            }
            buf = plain;
        }
        if (rinfo.port !== this.remote.port) {
            this.opts.log.debug(`RTP follows the remote to port ${rinfo.port}`);
            this.remote.port = rinfo.port;
        }
        this.received++;
        const pt = buf[1] & 0x7f;
        const cc = buf[0] & 0x0f;
        let off = 12 + cc * 4;
        if (buf[0] & 0x10 && buf.length >= off + 4) {
            off += 4 + buf.readUInt16BE(off + 2) * 4; // header extension
        }
        const payload = buf.subarray(off);
        if ((pt === this.localEventPt || pt === this.eventPt) && !AUDIO_PTS.has(pt) && payload.length >= 4) {
            const ts = buf.readUInt32BE(4);
            const digit = DTMF_CODES[payload[0]];
            if (this.tones && digit) {
                this.emit('tone-on', digit); // the start of this key may have been in the audio already
            }
            if (payload[1] & 0x80 && ts !== this.lastEventTs) {
                // the end packet comes three times: report the event once
                this.lastEventTs = ts;
                if (digit) {
                    this.emit('dtmf', digit);
                }
            }
        } else if (AUDIO_PTS.has(pt)) {
            if (!this.tones && !this.listenerCount('audio')) {
                return;
            }
            const ts = buf.readUInt32BE(4);
            if (pt === 9) {
                const pcm = this.g722In.decode(payload);
                if (this.tones) {
                    this.findTones(this.toneDown.push(pcm), ts);
                }
                this.emit('audio', pcm);
            } else {
                const narrow = g711.decode(payload, pt === 0 ? 'PCMU' : 'PCMA');
                this.findTones(narrow, ts);
                this.emit('audio', this.up.push(narrow));
            }
        } else if (pt !== 13 && !this.unknownPt.has(pt)) {
            // once per payload type: shows what the remote sends that is not used (e.g. events of another type)
            this.unknownPt.add(pt);
            this.opts.log.debug(`RTP: payload type ${pt} received but not used (${payload.length} bytes)`);
        }
    }

    /** Looks for DTMF tones in one packet; late packets are left out, missing ones count as silence. */
    private findTones(pcm: Int16Array, ts: number): void {
        if (!this.tones) {
            return;
        }
        const gap = this.nextTs === null ? 0 : (ts - this.nextTs) | 0;
        if (gap < 0 && gap > -LATE) {
            return;
        }
        this.nextTs = (ts + pcm.length) >>> 0;
        if (gap) {
            this.tones.skip(gap > 0 ? gap : LATE); // backwards: the remote started again
        }
        const keys = this.tones.push(pcm, Date.now());
        for (const key of keys) {
            this.emit('tone', key, this.tones.since);
        }
        if (this.tones.sounding) {
            this.emit('tone-on', this.tones.active);
        }
    }

    /** Stops sending and closes the port. */
    close(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.opts.timers.clearTimeout(this.timer);
        this.timer = null;
        for (const q of [...this.queue.splice(0), ...(this.held || []).splice(0)]) {
            q.reject(new Error('call ended'));
        }
        this.socket?.close();
        this.socket = null;
    }
}
