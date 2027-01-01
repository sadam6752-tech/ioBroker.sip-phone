/*
 * Speech output over a server with the OpenAI audio API (POST <base>/audio/speech): OpenRouter (one key for the
 * speech models of many vendors, e.g. heygen/heygen-voice-1-turbo or elevenlabs/eleven-flash-v2.5), OpenAI itself,
 * or a local server with the same API. The same idea as the speech output of ioBroker.assistant.
 *
 * OpenRouter answers `pcm` (raw 16-bit mono, 24 kHz unless the content type names a rate) and, for MiniMax models,
 * only `mp3`; other servers are asked for `wav`. The voices belong to the model: the public model list of OpenRouter
 * names them (`supported_voices`), and a model without a configured voice speaks with its first voice for the
 * language.
 */

import { decodeAudio, toPhone } from './audio/pcm';

export type SpeechProvider = 'voice' | 'openrouter' | 'openai';

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
export const OPENAI_URL = 'https://api.openai.com/v1';

/** Model when none is set */
export const DEFAULT_MODEL: Record<Exclude<SpeechProvider, 'voice'>, string> = {
    openrouter: 'heygen/heygen-voice-1-turbo',
    openai: 'gpt-4o-mini-tts',
};

/** Speech recognition model when none is set */
export const DEFAULT_STT_MODEL: Record<Exclude<SpeechProvider, 'voice'>, string> = {
    openrouter: 'openai/whisper-large-v3-turbo',
    openai: 'whisper-1',
};

/** Voice of OpenAI when none is set (the OpenAI voices speak every language) */
const OPENAI_VOICE = 'alloy';

/** Rate of raw PCM when the content type names none (OpenRouter documents 24 kHz) */
const PCM_RATE = 24000;

/** Vendors whose speech models only answer mp3 */
const MP3_ONLY = ['minimax/'];

const HEADERS = { 'X-Title': 'ioBroker.sip-phone' };

const LIST_TTL_MS = 60 * 60 * 1000;

/** A speech model of OpenRouter */
export interface SpeechModel {
    id: string;
    name: string;
    /** Its voices, empty when the model names none */
    voices: string[];
}

/** Speech models of OpenRouter: text to speech or speech to text */
export type ModelKind = 'speech' | 'transcription';

const modelLists = new Map<ModelKind, { at: number; models: Promise<SpeechModel[]> }>();

/**
 * The speech models of OpenRouter. The list is public (no key) and kept for an hour; a failed request is not
 * kept.
 *
 * @param fetchImpl fetch (tests)
 * @param kind speech = text to speech, transcription = speech to text
 */
export function openRouterModels(fetchImpl: typeof fetch = fetch, kind: ModelKind = 'speech'): Promise<SpeechModel[]> {
    const cached = modelLists.get(kind);
    if (cached && Date.now() - cached.at < LIST_TTL_MS) {
        return cached.models;
    }
    const models = (async () => {
        const res = await fetchImpl(`${OPENROUTER_URL}/models?output_modalities=${kind}`, {
            headers: HEADERS,
            signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
            throw new Error(`OpenRouter model list: HTTP ${res.status}`);
        }
        const body = (await res.json()) as { data?: { id?: unknown; name?: unknown; supported_voices?: unknown }[] };
        return (body.data || [])
            .filter(m => typeof m.id === 'string' && m.id)
            .map(m => ({
                id: m.id as string,
                name: typeof m.name === 'string' ? m.name : (m.id as string),
                voices: Array.isArray(m.supported_voices)
                    ? m.supported_voices.filter((v): v is string => typeof v === 'string')
                    : [],
            }));
    })();
    const entry = { at: Date.now(), models };
    modelLists.set(kind, entry);
    models.catch(() => {
        if (modelLists.get(kind) === entry) {
            modelLists.delete(kind);
        }
    });
    return models;
}

/** Forgets the cached model list (tests) */
export function clearModelList(): void {
    modelLists.clear();
}

/**
 * Voices named after a locale (`de-DE-Klaus`, `ru_RU-…`) are narrowed to the language if that leaves any; other
 * names (`Kore`, `george`) say nothing about the language.
 *
 * @param voices the voices of the model
 * @param language ISO 639-1 ('' = all)
 */
export function voicesForLanguage(voices: string[], language: string): string[] {
    const lang = (language || '').split(/[-_]/)[0].toLowerCase();
    if (!lang) {
        return voices;
    }
    const matching = voices.filter(v => new RegExp(`^${lang}[-_][A-Za-z]{2}\\b`, 'i').test(v));
    return matching.length ? matching : voices;
}

/** Whether a voice can speak the language: a locale voice only its own, other names every language */
export function voiceFitsLanguage(voice: string, language: string): boolean {
    const m = /^([a-z]{2,3})[-_][A-Za-z]{2}\b/i.exec(voice);
    const lang = (language || '').split(/[-_]/)[0].toLowerCase();
    return !m || !lang || m[1].toLowerCase() === lang;
}

/**
 * Raw 16-bit PCM (little endian, mono) to 16 kHz.
 *
 * @param pcm the samples
 * @param rate their rate
 * @param gainDb gain
 */
export function rawPcmToPhone(pcm: Buffer, rate: number, gainDb = 0): Int16Array {
    const n = Math.floor(pcm.length / 2);
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        samples[i] = pcm.readInt16LE(i * 2) / 32768;
    }
    return toPhone(samples, rate, gainDb);
}

/** Settings of the speech server */
export interface ServerTts {
    provider: Exclude<SpeechProvider, 'voice'>;
    /** Base URL for 'openai' ('' = api.openai.com); OpenRouter has a fixed one */
    url?: string;
    apiKey?: string;
    model?: string;
    /** Voice ('' = the first voice of the model for the language) */
    voice?: string;
    /** Longest time for the answer */
    timeoutMs?: number;
    /** fetch (tests) */
    fetchImpl?: typeof fetch;
}

/** The voice used for a text: the given one if it fits the language, else the first of the model */
export async function chooseVoice(o: ServerTts, model: string, language: string): Promise<string> {
    const voice = String(o.voice || '').trim();
    if (voice && voiceFitsLanguage(voice, language)) {
        return voice;
    }
    if (o.provider === 'openai') {
        return voice || OPENAI_VOICE;
    }
    try {
        const models = await openRouterModels(o.fetchImpl);
        const voices = models.find(m => m.id === model)?.voices || [];
        return voicesForLanguage(voices, language)[0] || voice;
    } catch {
        return voice;
    }
}

/**
 * Speech from text as 16 kHz samples.
 *
 * @param o the server
 * @param r text, language, gain and the ffmpeg for compressed answers
 * @param r.text the text
 * @param r.language its language (ISO 639-1)
 * @param r.gainDb gain
 * @param r.ffmpeg ffmpeg for mp3
 */
export async function serverSynthesize(
    o: ServerTts,
    r: { text: string; language?: string; gainDb?: number; ffmpeg?: string },
): Promise<Int16Array> {
    const text = String(r.text || '').trim();
    if (!text) {
        throw new Error('no text');
    }
    if (o.provider === 'openrouter' && !o.apiKey) {
        throw new Error('OpenRouter needs an API key');
    }
    const model = String(o.model || '').trim() || DEFAULT_MODEL[o.provider];
    const base = (o.provider === 'openrouter' ? OPENROUTER_URL : String(o.url || '').trim() || OPENAI_URL).replace(
        /\/+$/,
        '',
    );
    const endpoint = /\/audio\/speech$/.test(base) ? base : `${base}/audio/speech`;
    const language = String(r.language || '').toLowerCase();
    const voice = await chooseVoice(o, model, language);
    const mp3 = MP3_ONLY.some(prefix => model.startsWith(prefix));
    const format = o.provider === 'openrouter' ? (mp3 ? 'mp3' : 'pcm') : 'wav';
    const body: Record<string, unknown> = { model, input: text, response_format: format };
    if (voice) {
        body.voice = voice;
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (o.provider === 'openrouter') {
        Object.assign(headers, HEADERS);
    }
    if (o.apiKey) {
        headers.Authorization = `Bearer ${o.apiKey}`;
    }
    const res = await (o.fetchImpl || fetch)(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(o.timeoutMs || 30_000),
    });
    if (!res.ok) {
        let detail = '';
        try {
            detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 200);
        } catch {
            // no body
        }
        throw new Error(`speech of ${model}: HTTP ${res.status}${detail ? ` ${detail}` : ''}`);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (!audio.length) {
        throw new Error(`speech of ${model}: empty answer`);
    }
    const type = res.headers.get('content-type') || '';
    const isRiff = audio.length >= 12 && audio.toString('latin1', 0, 4) === 'RIFF';
    if (format === 'pcm' && !isRiff && !/mpeg|mp3|ogg|opus|aac|flac/i.test(type)) {
        const rate = /(?:^|[;\s])(?:rate|sample_?rate)=(\d+)/i.exec(type);
        return rawPcmToPhone(audio, rate ? Number(rate[1]) : PCM_RATE, r.gainDb || 0);
    }
    return decodeAudio(audio, { gainDb: r.gainDb, ffmpeg: r.ffmpeg });
}
