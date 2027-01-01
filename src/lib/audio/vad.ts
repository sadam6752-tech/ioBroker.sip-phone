/*
 * Finds a spoken phrase in 20 ms frames of audio: the level of a frame against the noise of the line.
 * Speech starts after a few loud frames (a click is not a phrase), ends after a pause, and the phrase keeps a little
 * of the audio before its start so the first sound is not cut off.
 */

export interface VadOptions {
    /** Pause that ends a phrase */
    endSilenceMs?: number;
    /** Longest phrase; longer speech is cut here */
    maxPhraseMs?: number;
    /** Speech shorter than this is not a phrase (a cough, a click) */
    minSpeechMs?: number;
    /** Lowest level that counts as speech, RMS of 16-bit samples */
    minLevel?: number;
}

const FRAME_MS = 20;
const START_FRAMES = 3; // 60 ms of loud frames start a phrase
const PREROLL_FRAMES = 15; // 300 ms before the start are kept

/** Root mean square of the samples */
export function rms(pcm: Int16Array): number {
    if (!pcm.length) {
        return 0;
    }
    let sum = 0;
    for (const v of pcm) {
        sum += v * v;
    }
    return Math.sqrt(sum / pcm.length);
}

/** Phrase detector: feed it frames, it returns a phrase when one is complete. */
export class Vad {
    private readonly endFrames: number;
    private readonly maxFrames: number;
    private readonly minSpeechFrames: number;
    private readonly minLevel: number;
    /** Level of the line without speech */
    noise = 0;
    private loud = 0;
    private quiet = 0;
    private speechFrames = 0;
    private readonly before: Int16Array[] = [];
    private phrase: Int16Array[] | null = null;
    private spokenFrames = 0;

    constructor(o: VadOptions = {}) {
        this.endFrames = Math.max(5, Math.round((o.endSilenceMs ?? 700) / FRAME_MS));
        this.maxFrames = Math.max(50, Math.round((o.maxPhraseMs ?? 20_000) / FRAME_MS));
        this.minSpeechFrames = Math.max(1, Math.round((o.minSpeechMs ?? 250) / FRAME_MS));
        this.minLevel = o.minLevel ?? 400;
    }

    /** true while a phrase is being heard */
    get speaking(): boolean {
        return this.phrase !== null;
    }

    /** Milliseconds of loud frames in all phrases so far, without their pauses */
    get speechMs(): number {
        return this.spokenFrames * FRAME_MS;
    }

    private threshold(): number {
        return Math.max(this.minLevel, this.noise * 3);
    }

    /**
     * One frame of audio.
     *
     * @returns The phrase when this frame completed one, else null
     */
    push(frame: Int16Array): Int16Array | null {
        const level = rms(frame);
        const isLoud = level > this.threshold();
        if (!this.phrase) {
            if (!isLoud) {
                // follow the noise of the line, slowly, and only with frames that are not speech
                this.noise = this.noise ? this.noise * 0.95 + level * 0.05 : level;
            }
            this.before.push(frame);
            if (this.before.length > PREROLL_FRAMES + START_FRAMES) {
                this.before.shift();
            }
            this.loud = isLoud ? this.loud + 1 : 0;
            if (this.loud >= START_FRAMES) {
                this.phrase = this.before.splice(0);
                this.speechFrames = this.loud;
                this.spokenFrames += this.loud;
                this.quiet = 0;
            }
            return null;
        }
        this.phrase.push(frame);
        if (isLoud) {
            this.speechFrames++;
            this.spokenFrames++;
            this.quiet = 0;
        } else {
            this.quiet++;
        }
        if (this.quiet >= this.endFrames || this.phrase.length >= this.maxFrames) {
            const frames = this.phrase;
            const speech = this.speechFrames;
            const quiet = this.quiet;
            this.reset();
            if (speech < this.minSpeechFrames) {
                return null;
            }
            // the pause at the end is not needed for the recognition, keep 200 ms of it
            const keep = frames.length - Math.max(0, quiet - 10);
            return join(frames.slice(0, keep));
        }
        return null;
    }

    /** Forgets a phrase in progress (keeps the noise level). */
    reset(): void {
        this.phrase = null;
        this.loud = 0;
        this.quiet = 0;
        this.speechFrames = 0;
        this.before.length = 0;
    }
}

function join(frames: Int16Array[]): Int16Array {
    const out = new Int16Array(frames.reduce((n, f) => n + f.length, 0));
    let pos = 0;
    for (const f of frames) {
        out.set(f, pos);
        pos += f.length;
    }
    return out;
}
