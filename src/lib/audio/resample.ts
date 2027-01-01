/*
 * Sample rate conversion with windowed sinc filters. Audio files and speech go to the 16 kHz of the adapter in one piece;
 * a G.711 stream goes frame by frame between 16 kHz and 8 kHz, with the filter state kept from frame to frame.
 */

/** Zero crossings of the sinc on each side */
const WINGS = 16;

/** Low pass at the time x (in input samples), cutoff as a part of the input rate (0.5 = its Nyquist frequency) */
function lowPass(x: number, cutoff: number, half: number): number {
    if (Math.abs(x) >= half) {
        return 0;
    }
    const t = 2 * cutoff * x;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const u = (Math.PI * x) / half;
    return 2 * cutoff * sinc * (0.42 + 0.5 * Math.cos(u) + 0.08 * Math.cos(2 * u)); // Blackman window
}

function gcd(a: number, b: number): number {
    return b ? gcd(b, a % b) : a;
}

/** Converts a whole piece of audio to another rate. */
export function resample(src: Float32Array, from: number, to: number): Float32Array {
    if (from === to || !src.length) {
        return src;
    }
    const g = gcd(from, to);
    const phases = to / g;
    const step = from / g;
    const cutoff = 0.5 * 0.94 * Math.min(1, to / from);
    const half = WINGS / (2 * cutoff);
    const reach = Math.ceil(half);
    const taps = 2 * reach;
    // one filter per position between two input samples, each with the gain 1
    const filters: Array<Float32Array | undefined> = new Array<Float32Array | undefined>(phases);
    const filterOf = (phase: number): Float32Array => {
        const f = new Float32Array(taps);
        let sum = 0;
        for (let k = 0; k < taps; k++) {
            f[k] = lowPass(k - reach + 1 - phase / phases, cutoff, half);
            sum += f[k];
        }
        return f.map(v => v / sum);
    };
    const out = new Float32Array(Math.floor((src.length * to) / from));
    for (let i = 0; i < out.length; i++) {
        const pos = i * step;
        const phase = pos % phases;
        const first = Math.floor(pos / phases) - reach + 1;
        const f = (filters[phase] ??= filterOf(phase));
        let sum = 0;
        for (let k = Math.max(0, -first); k < taps && first + k < src.length; k++) {
            sum += src[first + k] * f[k];
        }
        out[i] = sum;
    }
    return out;
}

/** Taps of the filter between 16 and 8 kHz: 2 ms of delay */
const HALF_TAPS = 63;
const HALF = ((): Float64Array => {
    const mid = (HALF_TAPS - 1) / 2;
    const f = Float64Array.from({ length: HALF_TAPS }, (_, i) => lowPass(i - mid, 0.232, mid + 1));
    const sum = f.reduce((a, b) => a + b, 0);
    return f.map(v => v / sum);
})();

function round16(v: number): number {
    return Math.max(-32768, Math.min(32767, Math.round(v)));
}

/** A stream from 16 to 8 kHz */
export class Down2 {
    private readonly past = new Float64Array(HALF_TAPS - 1);

    push(pcm: Int16Array): Int16Array {
        const x = new Float64Array(this.past.length + pcm.length);
        x.set(this.past);
        x.set(pcm, this.past.length);
        const out = new Int16Array(pcm.length >> 1);
        for (let i = 0; i < out.length; i++) {
            let sum = 0;
            for (let k = 0; k < HALF_TAPS; k++) {
                sum += x[2 * i + k] * HALF[k];
            }
            out[i] = round16(sum);
        }
        this.past.set(x.subarray(x.length - this.past.length));
        return out;
    }
}

/** A stream from 8 to 16 kHz */
export class Up2 {
    private readonly past = new Float64Array(HALF_TAPS - 1);

    push(pcm: Int16Array): Int16Array {
        const x = new Float64Array(this.past.length + pcm.length * 2);
        x.set(this.past);
        for (let i = 0; i < pcm.length; i++) {
            x[this.past.length + 2 * i] = pcm[i] * 2; // the zeros between the samples take half of the level
        }
        const out = new Int16Array(pcm.length * 2);
        for (let i = 0; i < out.length; i++) {
            let sum = 0;
            for (let k = i & 1; k < HALF_TAPS; k += 2) {
                sum += x[i + k] * HALF[k]; // only every second value is not zero
            }
            out[i] = round16(sum);
        }
        this.past.set(x.subarray(x.length - this.past.length));
        return out;
    }
}
