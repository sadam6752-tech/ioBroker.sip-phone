/*
 * G.711 A-law (PCMA, payload 8) and µ-law (PCMU, payload 0), ITU-T G.711. Encoders work on 16-bit signed PCM.
 */

const SEG_AEND = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];

/**
 * 16-bit sample → A-law byte
 */
export function linearToAlaw(sample: number): number {
    let pcm = Math.max(-32768, Math.min(32767, Math.round(sample))) >> 3;
    let mask = 0xd5;
    if (pcm < 0) {
        mask = 0x55;
        pcm = -pcm - 1;
    }
    let seg = 0;
    while (seg < 8 && pcm > SEG_AEND[seg]) {
        seg++;
    }
    if (seg >= 8) {
        return 0x7f ^ mask;
    }
    const mant = seg < 2 ? (pcm >> 1) & 0x0f : (pcm >> seg) & 0x0f;
    return ((seg << 4) | mant) ^ mask;
}

/**
 * A-law byte → 16-bit sample
 */
export function alawToLinear(byte: number): number {
    const a = byte ^ 0x55;
    const seg = (a & 0x70) >> 4;
    let t = (a & 0x0f) << 4;
    if (seg === 0) {
        t += 8;
    } else {
        t = (t + 0x108) << (seg - 1);
    }
    return a & 0x80 ? t : -t;
}

const BIAS = 0x84;
const CLIP = 32635;

/**
 * 16-bit sample → µ-law byte
 */
export function linearToUlaw(sample: number): number {
    let pcm = Math.max(-32768, Math.min(32767, Math.round(sample)));
    const sign = pcm < 0 ? 0x80 : 0;
    if (sign) {
        pcm = -pcm;
    }
    pcm = Math.min(pcm, CLIP) + BIAS;
    let exp = 7;
    for (let mask = 0x4000; (pcm & mask) === 0 && exp > 0; mask >>= 1) {
        exp--;
    }
    const mant = (pcm >> (exp + 3)) & 0x0f;
    return ~(sign | (exp << 4) | mant) & 0xff;
}

/**
 * µ-law byte → 16-bit sample
 */
export function ulawToLinear(byte: number): number {
    const u = ~byte & 0xff;
    const exp = (u >> 4) & 0x07;
    const t = ((((u & 0x0f) << 3) + BIAS) << exp) - BIAS;
    return u & 0x80 ? -t : t;
}

/**
 * Encodes samples.
 */
export function encode(pcm: Int16Array, codec: 'PCMA' | 'PCMU'): Buffer {
    const out = Buffer.alloc(pcm.length);
    const f = codec === 'PCMU' ? linearToUlaw : linearToAlaw;
    for (let i = 0; i < pcm.length; i++) {
        out[i] = f(pcm[i]);
    }
    return out;
}

/**
 * Decodes bytes.
 */
export function decode(data: Buffer, codec: 'PCMA' | 'PCMU'): Int16Array {
    const out = new Int16Array(data.length);
    const f = codec === 'PCMU' ? ulawToLinear : alawToLinear;
    for (let i = 0; i < data.length; i++) {
        out[i] = f(data[i]);
    }
    return out;
}
