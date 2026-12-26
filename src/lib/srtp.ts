/*
 * SRTP (RFC 3711) with keys from the SDP (SDES, RFC 4568): AES-128 in counter mode and HMAC-SHA1 with an 80 or 32 bit
 * tag, the suites every SIP provider offers (dus.net encrypts the audio this way when SIP runs over TLS). Only RTP is
 * protected; the phone sends no RTCP and ignores the one it gets.
 */

import * as crypto from 'node:crypto';

export type SrtpSuite = 'AES_CM_128_HMAC_SHA1_80' | 'AES_CM_128_HMAC_SHA1_32';

export const SRTP_SUITES: SrtpSuite[] = ['AES_CM_128_HMAC_SHA1_80', 'AES_CM_128_HMAC_SHA1_32'];

/** One a=crypto line: tag, suite and the master key with its salt */
export interface SrtpCrypto {
    tag: number;
    suite: SrtpSuite;
    /** 16 bytes key followed by 14 bytes salt */
    keySalt: Buffer;
}

/** A new random master key and salt */
export function newKeySalt(): Buffer {
    return crypto.randomBytes(30);
}

/** The a=crypto value for the SDP */
export function cryptoLine(c: SrtpCrypto): string {
    return `${c.tag} ${c.suite} inline:${c.keySalt.toString('base64')}`;
}

/**
 * Reads the a=crypto value of an SDP; null for a suite or key that is not supported (lifetime and MKI are
 * accepted as long as the MKI is not used, which providers do not).
 *
 * @param value - text after "a=crypto:"
 */
export function parseCrypto(value: string): SrtpCrypto | null {
    const m = /^(\d+)\s+(\S+)\s+inline:([A-Za-z0-9+/=]+)(\|[^\s]*)?/.exec(value.trim());
    if (!m || !SRTP_SUITES.includes(m[2] as SrtpSuite)) {
        return null;
    }
    const params = (m[4] || '').split('|').filter(Boolean);
    if (params.some(p => p.includes(':'))) {
        return null; // MKI: one key per packet index, not supported
    }
    const keySalt = Buffer.from(m[3], 'base64');
    if (keySalt.length !== 30) {
        return null;
    }
    return { tag: Number(m[1]), suite: m[2] as SrtpSuite, keySalt };
}

/** AES-128 in counter mode: the key stream XORed with the data */
function aesCm(key: Buffer, iv: Buffer, data: Buffer): Buffer {
    const c = crypto.createCipheriv('aes-128-ctr', key, iv);
    return Buffer.concat([c.update(data), c.final()]);
}

/** The session keys of a master key (RFC 3711 4.3.1, key derivation rate 0) */
function derive(master: Buffer, salt: Buffer, label: number, length: number): Buffer {
    const iv = Buffer.alloc(16);
    salt.copy(iv, 0, 0, 14);
    iv[7] ^= label; // key_id = label || index DIV kdr, with kdr 0 only the label (byte 7 of the 112 bit salt)
    return aesCm(master, iv, Buffer.alloc(length));
}

/** The SRTP context of one direction of one stream */
export class SrtpContext {
    private readonly key: Buffer;
    private readonly auth: Buffer;
    private readonly salt: Buffer;
    private readonly tagLength: number;
    /** Roll-over counter and the highest sequence number (per SSRC: one stream has one SSRC) */
    private roc = 0;
    private lastSeq = -1;

    constructor(c: SrtpCrypto) {
        const master = c.keySalt.subarray(0, 16);
        const masterSalt = c.keySalt.subarray(16, 30);
        this.key = derive(master, masterSalt, 0, 16);
        this.auth = derive(master, masterSalt, 1, 20);
        this.salt = derive(master, masterSalt, 2, 14);
        this.tagLength = c.suite === 'AES_CM_128_HMAC_SHA1_32' ? 4 : 10;
    }

    /** The counter of a packet: session salt XOR SSRC XOR packet index (RFC 3711 4.1.1) */
    private iv(ssrc: number, index: number): Buffer {
        const iv = Buffer.alloc(16);
        this.salt.copy(iv, 0);
        iv[4] ^= (ssrc >>> 24) & 0xff;
        iv[5] ^= (ssrc >>> 16) & 0xff;
        iv[6] ^= (ssrc >>> 8) & 0xff;
        iv[7] ^= ssrc & 0xff;
        // 48 bit index in bytes 8..13
        const hi = Math.floor(index / 0x100000000);
        const lo = index >>> 0;
        iv[8] ^= (hi >>> 8) & 0xff;
        iv[9] ^= hi & 0xff;
        iv[10] ^= (lo >>> 24) & 0xff;
        iv[11] ^= (lo >>> 16) & 0xff;
        iv[12] ^= (lo >>> 8) & 0xff;
        iv[13] ^= lo & 0xff;
        return iv;
    }

    private tag(authenticated: Buffer, roc: number): Buffer {
        const r = Buffer.alloc(4);
        r.writeUInt32BE(roc >>> 0, 0);
        return crypto
            .createHmac('sha1', this.auth)
            .update(authenticated)
            .update(r)
            .digest()
            .subarray(0, this.tagLength);
    }

    /**
     * Encrypts an RTP packet and appends the tag (sender side).
     *
     * @param packet - RTP header and payload
     */
    protect(packet: Buffer): Buffer {
        const seq = packet.readUInt16BE(2);
        if (this.lastSeq >= 0 && seq < this.lastSeq && this.lastSeq - seq > 0x8000) {
            this.roc = (this.roc + 1) >>> 0; // the sequence number wrapped
        }
        this.lastSeq = seq;
        const head = headerLength(packet);
        const index = this.roc * 0x10000 + seq;
        const out = Buffer.concat([
            packet.subarray(0, head),
            aesCm(this.key, this.iv(packet.readUInt32BE(8), index), packet.subarray(head)),
        ]);
        return Buffer.concat([out, this.tag(out, this.roc)]);
    }

    /**
     * Checks the tag and decrypts an SRTP packet (receiver side).
     *
     * @param packet - received SRTP packet
     * @returns the RTP packet, or null when the tag does not match
     */
    unprotect(packet: Buffer): Buffer | null {
        if (packet.length < 12 + this.tagLength) {
            return null;
        }
        const body = packet.subarray(0, packet.length - this.tagLength);
        const tag = packet.subarray(packet.length - this.tagLength);
        const seq = body.readUInt16BE(2);
        // the roll-over counter the sender most likely used (RFC 3711 3.3.1)
        let roc = this.roc;
        if (this.lastSeq >= 0) {
            if (this.lastSeq < 0x8000) {
                if (seq - this.lastSeq > 0x8000) {
                    roc = (this.roc - 1) >>> 0;
                }
            } else if (this.lastSeq - 0x8000 > seq) {
                roc = (this.roc + 1) >>> 0;
            }
        }
        if (!crypto.timingSafeEqual(this.tag(body, roc), tag)) {
            return null;
        }
        if (this.lastSeq < 0 || roc > this.roc || (roc === this.roc && seq > this.lastSeq)) {
            this.roc = roc;
            this.lastSeq = seq;
        }
        const head = headerLength(body);
        const index = roc * 0x10000 + seq;
        return Buffer.concat([
            body.subarray(0, head),
            aesCm(this.key, this.iv(body.readUInt32BE(8), index), body.subarray(head)),
        ]);
    }
}

/** Length of the RTP header with CSRC list and extension */
function headerLength(p: Buffer): number {
    let off = 12 + (p[0] & 0x0f) * 4;
    if (p[0] & 0x10 && p.length >= off + 4) {
        off += 4 + p.readUInt16BE(off + 2) * 4;
    }
    return Math.min(off, p.length);
}
