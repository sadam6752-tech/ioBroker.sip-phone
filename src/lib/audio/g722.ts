/*
 * G.722 at 64 kbit/s (payload 9), ITU-T G.722: 16 kHz audio in two bands of 8 kHz, each with an adaptive
 * differential coder (6 bits for the lower band, 2 for the upper one). 20 ms are 320 samples and 160 bytes. Both sides
 * keep a state for the whole stream, so one encoder and one decoder belong to one call. Block names as in the standard.
 */

const QMF = [3, -11, 12, 32, -210, 951, 3876, -805, 362, -156, 53, -11];
/** Decision levels of the lower band (6 bits) */
const Q6 = [
    0, 35, 72, 110, 150, 190, 233, 276, 323, 370, 422, 473, 530, 587, 650, 714, 786, 858, 940, 1023, 1121, 1219, 1339,
    1458, 1612, 1765, 1980, 2195, 2557, 2919,
];
/** Output codes of the lower band for negative and positive differences */
const ILN = [
    0, 63, 62, 31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4,
];
const ILP = [
    0, 61, 60, 59, 58, 57, 56, 55, 54, 53, 52, 51, 50, 49, 48, 47, 46, 45, 44, 43, 42, 41, 40, 39, 38, 37, 36, 35, 34,
    33, 32,
];
/** Inverse quantizers: 4 bits (the predictor of the lower band), 6 bits (its output), 2 bits (the upper band) */
const QM4 = [0, -20456, -12896, -8968, -6288, -4240, -2584, -1200, 20456, 12896, 8968, 6288, 4240, 2584, 1200, 0];
const QM6 = [
    -136, -136, -136, -136, -24808, -21904, -19008, -16704, -14984, -13512, -12280, -11192, -10232, -9360, -8576, -7856,
    -7192, -6576, -6000, -5456, -4944, -4464, -4008, -3576, -3168, -2776, -2400, -2032, -1688, -1360, -1040, -728,
    24808, 21904, 19008, 16704, 14984, 13512, 12280, 11192, 10232, 9360, 8576, 7856, 7192, 6576, 6000, 5456, 4944, 4464,
    4008, 3576, 3168, 2776, 2400, 2032, 1688, 1360, 1040, 728, 432, 136, -432, -136,
];
const QM2 = [-7408, -1616, 7408, 1616];
/** Step size: change of the logarithm by code, and its antilogarithm */
const WL = [-60, -30, 58, 172, 334, 538, 1198, 3042];
const RL42 = [0, 7, 6, 5, 4, 3, 2, 1, 7, 6, 5, 4, 3, 2, 1, 0];
const WH = [0, -214, 798];
const RH2 = [2, 1, 2, 1];
const ILB = [
    2048, 2093, 2139, 2186, 2233, 2282, 2332, 2383, 2435, 2489, 2543, 2599, 2656, 2714, 2774, 2834, 2896, 2960, 3025,
    3091, 3158, 3228, 3298, 3371, 3444, 3520, 3597, 3676, 3756, 3838, 3922, 4008,
];

function limit(v: number, min: number, max: number): number {
    return v < min ? min : v > max ? max : v;
}

function sat(v: number): number {
    return limit(v, -32768, 32767);
}

/** The adaptive predictor and the step size of one band */
class Band {
    /** Prediction of the next sample, and its part of the zeros */
    s = 0;
    private sz = 0;
    private readonly r = [0, 0, 0];
    private readonly p = [0, 0, 0];
    private readonly a = [0, 0, 0];
    private readonly b = [0, 0, 0, 0, 0, 0, 0];
    private readonly d = [0, 0, 0, 0, 0, 0, 0];
    private nb = 0;

    /** @param det - Step size at the start */
    constructor(public det: number) {}

    /** LOGSCL/LOGSCH and SCALEL/SCALEH: the next step size */
    adapt(change: number, max: number, shift: number): void {
        this.nb = limit(((this.nb * 127) >> 7) + change, 0, max);
        const base = ILB[(this.nb >> 6) & 31];
        const down = shift - (this.nb >> 11);
        this.det = (down < 0 ? base << -down : base >> down) << 2;
    }

    /** Block 4: adapts the predictor to the difference d0 and predicts the next sample */
    update(d0: number): void {
        const { r, p, a, b, d } = this;
        // RECONS, PARREC
        d[0] = d0;
        r[0] = sat(this.s + d0);
        p[0] = sat(this.sz + d0);
        const s0 = p[0] >> 15;
        const s1 = p[1] >> 15;
        // UPPOL2
        const a1x4 = sat(a[1] << 2);
        const w = Math.min(s0 === s1 ? -a1x4 : a1x4, 32767);
        const a2 = limit((w >> 7) + (s0 === p[2] >> 15 ? 128 : -128) + ((a[2] * 32512) >> 15), -12288, 12288);
        // UPPOL1
        const most = sat(15360 - a2);
        const a1 = limit(sat((s0 === s1 ? 192 : -192) + ((a[1] * 32640) >> 15)), -most, most);
        // UPZERO
        const step = d0 === 0 ? 0 : 128;
        const sign = d0 >> 15;
        for (let i = 1; i < 7; i++) {
            b[i] = sat((d[i] >> 15 === sign ? step : -step) + ((b[i] * 32640) >> 15));
        }
        // DELAYA
        for (let i = 6; i > 0; i--) {
            d[i] = d[i - 1];
        }
        for (let i = 2; i > 0; i--) {
            r[i] = r[i - 1];
            p[i] = p[i - 1];
        }
        a[1] = a1;
        a[2] = a2;
        // FILTEP, FILTEZ, PREDIC
        const sp = sat(((a1 * sat(r[1] + r[1])) >> 15) + ((a2 * sat(r[2] + r[2])) >> 15));
        let sz = 0;
        for (let i = 6; i > 0; i--) {
            sz += (b[i] * sat(d[i] + d[i])) >> 15;
        }
        this.sz = sat(sz);
        this.s = sat(sp + this.sz);
    }

    /** The lower band after a code: the predictor uses only its upper 4 bits */
    lower(code4: number): void {
        const d = (this.det * QM4[code4]) >> 15;
        this.adapt(WL[RL42[code4]], 18432, 8);
        this.update(d);
    }

    /** The upper band after a code; returns the difference */
    upper(code2: number): number {
        const d = (this.det * QM2[code2]) >> 15;
        this.adapt(WH[RH2[code2]], 22528, 10);
        this.update(d);
        return d;
    }
}

/** 16 kHz samples to G.722 */
export class G722Encoder {
    private readonly low = new Band(32);
    private readonly high = new Band(8);
    private readonly x = new Int32Array(24);

    /** Two samples become one byte; an odd last sample is dropped. */
    encode(pcm: Int16Array): Buffer {
        const { x, low, high } = this;
        const out = Buffer.alloc(pcm.length >> 1);
        for (let n = 0; n < out.length; n++) {
            x.copyWithin(0, 2);
            x[22] = pcm[2 * n];
            x[23] = pcm[2 * n + 1];
            let odd = 0;
            let even = 0;
            for (let i = 0; i < 12; i++) {
                odd += x[2 * i] * QMF[i];
                even += x[2 * i + 1] * QMF[11 - i];
            }
            const el = sat(((even + odd) >> 14) - low.s);
            const absLow = el >= 0 ? el : -(el + 1);
            let i = 1;
            while (i < 30 && absLow >= (Q6[i] * low.det) >> 12) {
                i++;
            }
            const ilow = el < 0 ? ILN[i] : ILP[i];
            low.lower(ilow >> 2);

            const eh = sat(((even - odd) >> 14) - high.s);
            const large = (eh >= 0 ? eh : -(eh + 1)) >= (564 * high.det) >> 12;
            const ihigh = eh < 0 ? (large ? 0 : 1) : large ? 2 : 3;
            high.upper(ihigh);
            out[n] = (ihigh << 6) | ilow;
        }
        return out;
    }
}

/** G.722 to 16 kHz samples */
export class G722Decoder {
    private readonly low = new Band(32);
    private readonly high = new Band(8);
    private readonly x = new Int32Array(24);

    decode(data: Buffer): Int16Array {
        const { x, low, high } = this;
        const out = new Int16Array(data.length * 2);
        for (let n = 0; n < data.length; n++) {
            const ilow = data[n] & 63;
            const rlow = limit(low.s + ((low.det * QM6[ilow]) >> 15), -16384, 16383);
            low.lower(ilow >> 2);
            const predicted = high.s;
            const rhigh = limit(high.upper(data[n] >> 6) + predicted, -16384, 16383);
            x.copyWithin(0, 2);
            x[22] = rlow + rhigh;
            x[23] = rlow - rhigh;
            let first = 0;
            let second = 0;
            for (let i = 0; i < 12; i++) {
                second += x[2 * i] * QMF[i];
                first += x[2 * i + 1] * QMF[11 - i];
            }
            out[2 * n] = sat(first >> 11);
            out[2 * n + 1] = sat(second >> 11);
        }
        return out;
    }
}
