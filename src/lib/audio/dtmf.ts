/*
 * DTMF tones in the audio itself (in-band): some lines send only the first key of a mobile phone as SIP INFO and the
 * others as tones. Goertzel filters on frames of 20 ms, one every 10 ms. A key counts when its two tones hold nearly
 * all the energy of 40 ms, or most of the energy of 50 ms: on a G.722 line the tones of a mobile phone fade and begin
 * with a much weaker high tone. Speech hardly ever does that: no key in 16 hours of read German and 2 hours of read
 * English, as A-law and as G.722.
 */

const RATE = 8000;
const FRAME = 160; // 20 ms
const STEP = 80; // 10 ms: each frame has one half in common with the next
const LOW = [697, 770, 852, 941];
const HIGH = [1209, 1336, 1477];
const KEYS = ['123', '456', '789', '*0#'];

/** Mean square of the quietest frame that is looked at (about -44 dBFS) */
const MIN_POWER = 200 * 200;
/** A clear frame: both tones together hold at least this part of the energy, and none is more than 10 dB stronger */
const CLEAR = { share: 0.85, lowTwist: 10, highTwist: 10 };
/** A frame that may belong to a tone: the low tone may be up to 20 dB stronger */
const WEAK = { share: 0.75, lowTwist: 100, highTwist: 10 };
/** Clear frames in a row until a key counts (40 ms) */
const ON_CLEAR = 3;
/** Clear or weak frames in a row until a key counts (50 ms) */
const ON_WEAK = 4;
/** Frames without the tone until the same key can count again (about 50 ms): a shorter dropout does not repeat it */
const OFF_FRAMES = 6;

/** Energy of one frequency in a frame, in the unit of the sum of the squared samples */
function goertzel(frame: Int16Array, freq: number): number {
    const coeff = 2 * Math.cos((2 * Math.PI * freq) / RATE);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < frame.length; i++) {
        const s = frame[i] + coeff * s1 - s2;
        s2 = s1;
        s1 = s;
    }
    return (2 * (s1 * s1 + s2 * s2 - coeff * s1 * s2)) / frame.length;
}

function strongest(frame: Int16Array, freqs: number[]): { index: number; energy: number } {
    let index = 0;
    let energy = -1;
    freqs.forEach((f, i) => {
        const e = goertzel(frame, f);
        if (e > energy) {
            energy = e;
            index = i;
        }
    });
    return { index, energy };
}

interface Heard {
    /** The key in a frame, '' = none */
    key: string;
    clear: boolean;
}

const NOTHING: Heard = { key: '', clear: false };

/** Finds the keys 0-9 * # in 8 kHz samples. */
export class DtmfDetector {
    private readonly frame = new Int16Array(FRAME);
    private filled = 0;
    private candidate = '';
    private candidateAt = 0;
    private seen = 0;
    private seenClear = 0;
    private missing = 0;
    /** The key whose tone is on, '' = none */
    active = '';
    private at = 0;
    /** When the samples arrived in which the last recognized tone began */
    since = 0;

    /** The tone of a key is in the last frame */
    get sounding(): boolean {
        return this.active !== '' && this.missing === 0;
    }

    /**
     * Takes the next samples (any number).
     *
     * @param pcm the samples
     * @param at when they arrived (ms)
     * @returns the keys whose tone was recognized in them
     */
    push(pcm: Int16Array, at = 0): string[] {
        this.at = at;
        const keys: string[] = [];
        let pos = 0;
        while (pos < pcm.length) {
            const n = Math.min(FRAME - this.filled, pcm.length - pos);
            this.frame.set(pcm.subarray(pos, pos + n), this.filled);
            this.filled += n;
            pos += n;
            if (this.filled === FRAME) {
                const key = this.next(this.classify(this.frame));
                this.frame.copyWithin(0, STEP);
                this.filled = FRAME - STEP;
                if (key) {
                    keys.push(key);
                }
            }
        }
        return keys;
    }

    /** Samples are missing in the audio: lost packets, or a pause for which nothing was sent. */
    skip(samples: number): void {
        this.filled = 0;
        for (let i = Math.min(OFF_FRAMES, Math.round(samples / STEP)); i > 0; i--) {
            this.next(NOTHING);
        }
    }

    private classify(frame: Int16Array): Heard {
        let total = 0;
        for (let i = 0; i < frame.length; i++) {
            total += frame[i] * frame[i];
        }
        if (total < MIN_POWER * frame.length) {
            return NOTHING;
        }
        const low = strongest(frame, LOW);
        const high = strongest(frame, HIGH);
        const within = (limit: typeof CLEAR): boolean =>
            low.energy + high.energy >= limit.share * total &&
            low.energy <= limit.lowTwist * high.energy &&
            high.energy <= limit.highTwist * low.energy;
        return within(WEAK) ? { key: KEYS[low.index][high.index], clear: within(CLEAR) } : NOTHING;
    }

    private next({ key, clear }: Heard): string {
        if (this.active) {
            // the tone goes on until it is missing for some frames: a disturbed frame does not repeat the key
            this.missing = key === this.active ? 0 : this.missing + 1;
            if (this.missing >= OFF_FRAMES) {
                this.active = '';
            }
        }
        if (!key || key !== this.candidate) {
            this.candidate = key;
            this.seen = 0;
            this.seenClear = 0;
            this.candidateAt = this.at;
        }
        if (key) {
            this.seen++;
            this.seenClear = clear ? this.seenClear + 1 : 0;
        }
        if (!this.active && key && (this.seen >= ON_WEAK || this.seenClear >= ON_CLEAR)) {
            this.active = key;
            this.missing = 0;
            this.since = this.candidateAt;
            return key;
        }
        return '';
    }
}

/**
 * The SIP message or event of a key belongs to a tone that begins at most this much later or ended at most this much
 * earlier. Measured at a FRITZ!Box 7690: 5 to 10 ms from the beginning of the tone, either may be first; an event is
 * reported only when the key is released.
 */
const SAME_KEY_MS = 250;
/** How long a signal waits for its tone, which is recognized a little after its beginning */
const KEEP_MS = 1000;

interface Tone {
    key: string;
    end: number;
}

/**
 * Counts a key once when it comes both as a signal (SIP INFO, RFC 4733) and as a tone, in any order. Every signal
 * cancels at most one tone and the other way round, so the same key pressed twice stays two keys. The times are those
 * of the arrival.
 */
export class KeyFilter {
    /** Counted tones without a signal so far */
    private tones: Tone[] = [];
    /** Counted signals without a tone so far */
    private signals: Array<{ key: string; at: number }> = [];
    private lastTone: Tone | null = null;

    /**
     * Takes a key that came as SIP INFO or RFC 4733 event.
     *
     * @returns false when its tone was counted already
     */
    signal(key: string, now: number): boolean {
        this.tones = this.tones.filter(t => now <= t.end + SAME_KEY_MS);
        const i = this.tones.findIndex(t => t.key === key);
        if (i >= 0) {
            this.tones.splice(i, 1);
            return false;
        }
        this.signals = this.signals.filter(s => now - s.at <= KEEP_MS);
        this.signals.push({ key, at: now });
        return true;
    }

    /**
     * Takes a key that came as a tone.
     *
     * @param key the key
     * @param start when the tone began, a little before it was recognized
     * @param now when it was recognized
     * @returns false when its signal was counted already
     */
    tone(key: string, start: number, now: number): boolean {
        const tone = { key, end: now };
        this.lastTone = tone;
        this.signals = this.signals.filter(s => s.at >= start - SAME_KEY_MS);
        const i = this.signals.findIndex(s => s.key === key);
        if (i >= 0) {
            this.signals.splice(i, 1);
            return false;
        }
        this.tones.push(tone);
        return true;
    }

    /** The key is still held; an old tone of the same key does not go on. */
    toneOn(key: string, now: number): void {
        const last = this.lastTone;
        if (last && last.key === key && now <= last.end + SAME_KEY_MS) {
            last.end = now;
        }
    }
}
