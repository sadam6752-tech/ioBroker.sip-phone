/*
 * Cache of synthesized speech: a voice alarm says the same text again and again (every repetition, every number of
 * the escalation list, every new alarm), and the TTS of voice.0 takes a second or more per text. The finished
 * samples are kept in memory, the least recently used are dropped first. Two requests for the same text while it is
 * being synthesized share one synthesis; a failed one is not kept.
 */

export interface TtsKey {
    instance: string;
    voice?: string;
    /** Language of the text, when it picks the voice */
    language?: string;
    text: string;
    gainDb?: number;
}

/** Least recently used cache of speech samples. */
export class TtsCache {
    private readonly entries = new Map<string, Promise<Int16Array>>();
    private readonly sizes = new Map<string, number>();
    private bytes = 0;
    hits = 0;
    misses = 0;

    /**
     * @param maxEntries - Texts kept at most
     * @param maxBytes - Memory for the samples at most (2 bytes per sample, 32 000 bytes per second)
     */
    constructor(
        private readonly maxEntries = 50,
        private readonly maxBytes = 32 * 1024 * 1024,
    ) {}

    static keyOf(k: TtsKey): string {
        return JSON.stringify([k.instance, k.voice || '', k.language || '', k.text.trim(), k.gainDb || 0]);
    }

    /** The speech for the key: from the cache, or made by synthesize and kept. */
    get(key: TtsKey, synthesize: () => Promise<Int16Array>): Promise<Int16Array> {
        const k = TtsCache.keyOf(key);
        const cached = this.entries.get(k);
        if (cached) {
            this.hits++;
            // most recently used moves to the end
            this.entries.delete(k);
            this.entries.set(k, cached);
            return cached;
        }
        this.misses++;
        const made = synthesize().then(
            pcm => {
                if (this.entries.get(k) === made) {
                    this.sizes.set(k, pcm.byteLength);
                    this.bytes += pcm.byteLength;
                    this.trim();
                }
                return pcm;
            },
            (e: unknown) => {
                if (this.entries.get(k) === made) {
                    this.entries.delete(k);
                }
                throw e;
            },
        );
        this.entries.set(k, made);
        this.trim();
        return made;
    }

    /** Number of kept texts */
    get size(): number {
        return this.entries.size;
    }

    /** Memory used by the finished samples */
    get usedBytes(): number {
        return this.bytes;
    }

    clear(): void {
        this.entries.clear();
        this.sizes.clear();
        this.bytes = 0;
    }

    private trim(): void {
        for (const k of this.entries.keys()) {
            if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) {
                return;
            }
            if (this.entries.size === 1) {
                return; // the newest one stays even when it alone is larger than the limit
            }
            this.entries.delete(k);
            this.bytes -= this.sizes.get(k) || 0;
            this.sizes.delete(k);
        }
    }
}
