/*
 * Listening in a call: wait for a phrase of the other side (or a digit), turn it into text with the speech
 * recognition of ioBroker.voice or an OpenAI compatible server, and understand the few words the phone itself must
 * know — yes, no and goodbye — in German, English and Russian (and the yes/no of the other adapter languages).
 */

import { RATE } from './audio/pcm';
import { Vad, type VadOptions } from './audio/vad';
import type { Call } from './call';
import type { Timers } from './types';
import type { SpeechProvider } from './tts-server';

export type Heard =
    { kind: 'phrase'; pcm: Int16Array } | { kind: 'digit'; digit: string } | { kind: 'silence' } | { kind: 'ended' };

/**
 * Waits for one phrase or one digit of the other side.
 *
 * o.waitMs is the time for the phrase to start (a phrase that has started is heard to its end); audio of the first
 * o.ignoreMs milliseconds is dropped (the tail of what we just said).
 */
export function listen(
    call: Call,
    o: { timers: Timers; waitMs: number; ignoreMs?: number; vad?: VadOptions },
): Promise<Heard> {
    const rtp = call.rtp;
    if (!rtp || call.state !== 'connected') {
        return Promise.resolve({ kind: 'ended' });
    }
    return new Promise(resolve => {
        const vad = new Vad(o.vad);
        const ignoreUntil = Date.now() + (o.ignoreMs ?? 0);
        let timer: unknown = null;
        const handlers: { audio?: (f: Int16Array) => void; digit?: (d: string) => void; end?: () => void } = {};
        const finish = (h: Heard): void => {
            o.timers.clearTimeout(timer);
            if (handlers.audio) {
                rtp.removeListener('audio', handlers.audio);
            }
            if (handlers.digit) {
                call.removeListener('dtmf', handlers.digit);
            }
            if (handlers.end) {
                call.removeListener('end', handlers.end);
            }
            resolve(h);
        };
        const giveUp = (): void => {
            if (vad.speaking) {
                timer = o.timers.setTimeout(giveUp, 500); // let the phrase end
                return;
            }
            finish({ kind: 'silence' });
        };
        handlers.audio = frame => {
            if (Date.now() < ignoreUntil) {
                return;
            }
            const phrase = vad.push(frame);
            if (phrase) {
                finish({ kind: 'phrase', pcm: phrase });
            }
        };
        handlers.digit = d => finish({ kind: 'digit', digit: d });
        handlers.end = () => finish({ kind: 'ended' });
        rtp.on('audio', handlers.audio);
        call.on('dtmf', handlers.digit);
        call.once('end', handlers.end);
        timer = o.timers.setTimeout(giveUp, Math.max(100, o.waitMs));
    });
}

/** Turns speech into text */
export interface Transcriber {
    transcribe(pcm: Int16Array, language?: string): Promise<string>;
}

/** Time for the speech recognition: 30 s, and one second more per second of a long recording (answering machine) */
export function timeoutFor(pcm: Int16Array): number {
    return 30_000 + Math.round((pcm.length / RATE) * 1000);
}

/** 16-bit samples as little endian bytes */
export function pcmBytes(pcm: Int16Array): Buffer {
    const buf = Buffer.alloc(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) {
        buf.writeInt16LE(pcm[i], i * 2);
    }
    return buf;
}

/** A WAV file of mono samples */
export function toWav(pcm: Int16Array, rate = RATE): Buffer {
    const data = pcmBytes(pcm);
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + data.length, 4);
    head.write('WAVE', 8);
    head.write('fmt ', 12);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20); // PCM
    head.writeUInt16LE(1, 22); // mono
    head.writeUInt32LE(rate, 24);
    head.writeUInt32LE(rate * 2, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write('data', 36);
    head.writeUInt32LE(data.length, 40);
    return Buffer.concat([head, data]);
}

/**
 * Speech recognition of an ioBroker.voice instance (sendTo transcribe with raw PCM).
 */
export function voiceTranscriber(
    sendTo: (instance: string, command: string, message: unknown, opts: { timeout: number }) => Promise<unknown>,
    instance: string,
): Transcriber {
    return {
        async transcribe(pcm, language) {
            const msg: Record<string, unknown> = { pcm: pcmBytes(pcm).toString('base64'), sampleRate: RATE };
            if (language) {
                msg.language = language;
            }
            const res = (await sendTo(instance, 'transcribe', msg, { timeout: timeoutFor(pcm) })) as
                { text?: string; error?: string } | null | undefined;
            if (!res || res.error) {
                throw new Error(
                    `speech recognition of ${instance} failed: ${res?.error || 'no answer (is the instance running?)'}`,
                );
            }
            return String(res.text || '').trim();
        },
    };
}

/**
 * Speech recognition of an OpenAI compatible server (POST <url>/audio/transcriptions with a WAV file).
 *
 * @param url - Base URL such as http://host:8000/v1, or the full URL of the transcriptions endpoint
 */
export function httpTranscriber(
    url: string,
    o: { apiKey?: string; model?: string; headers?: Record<string, string>; fetchImpl?: typeof fetch } = {},
): Transcriber {
    const base = url.trim().replace(/\/+$/, '');
    const endpoint = /\/audio\/transcriptions$/.test(base) ? base : `${base}/audio/transcriptions`;
    return {
        async transcribe(pcm, language) {
            const form = new FormData();
            form.append('file', new Blob([toWav(pcm)], { type: 'audio/wav' }), 'speech.wav');
            form.append('model', o.model || 'whisper-1');
            form.append('response_format', 'json');
            if (language) {
                form.append('language', language);
            }
            const res = await (o.fetchImpl || fetch)(endpoint, {
                method: 'POST',
                body: form,
                headers: { ...o.headers, ...(o.apiKey ? { Authorization: `Bearer ${o.apiKey}` } : {}) },
                signal: AbortSignal.timeout(timeoutFor(pcm)),
            });
            if (!res.ok) {
                let detail = '';
                try {
                    detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 200);
                } catch {
                    // no body
                }
                throw new Error(`speech recognition ${endpoint}: HTTP ${res.status}${detail ? ` ${detail}` : ''}`);
            }
            const json = (await res.json()) as { text?: string };
            return String(json.text || '').trim();
        },
    };
}

/**
 * The speech recognition models of a server with the OpenAI API (GET <url>/models), for the settings. speaches
 * marks them with task "automatic-speech-recognition"; without that mark the ids that name a transcription model
 * are taken (whisper, transcribe, asr, parakeet …).
 *
 * @param url base URL such as http://host:8000/v1
 * @param apiKey key, if the server wants one
 * @param fetchImpl fetch (tests)
 */
export async function serverSttModels(
    url: string,
    apiKey?: string,
    fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
    const base = url
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/audio\/transcriptions$/, '');
    const res = await fetchImpl(`${base}/models`, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
        throw new Error(`model list of ${base}: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { data?: { id?: unknown; task?: unknown }[] };
    const models = (body.data || []).filter(m => typeof m.id === 'string' && m.id);
    const marked = models.some(m => typeof m.task === 'string');
    return models
        .filter(m =>
            marked
                ? m.task === 'automatic-speech-recognition'
                : /whisper|transcri|asr|stt|parakeet|canary|voxtral/i.test(m.id as string),
        )
        .map(m => m.id as string);
}

/**
 * Speech recognition with a second one when the first fails (no answer, an error): e.g. a cloud model first, the
 * local ioBroker.voice when it does not answer. An empty text is an answer (nothing was said), not a failure.
 *
 * @param primary the first
 * @param fallback the second
 * @param onFail told why the first failed
 */
export function withFallback(primary: Transcriber, fallback: Transcriber, onFail: (e: Error) => void): Transcriber {
    return {
        async transcribe(pcm, language) {
            try {
                return await primary.transcribe(pcm, language);
            } catch (e) {
                onFail(e as Error);
                return fallback.transcribe(pcm, language);
            }
        },
    };
}

/** The language code a route is chosen by: "de-DE" and "de_DE" are "de" */
export function languageKey(language?: string): string {
    return String(language || '')
        .trim()
        .toLowerCase()
        .split(/[-_]/)[0];
}

/**
 * Speech recognition chosen by the language of the call: one model is rarely good in every language (Canary of
 * ioBroker.voice for Russian, Whisper for German). A language without a route uses the default.
 *
 * @param routes language code → speech recognition
 * @param fallback the speech recognition of every other language
 * @param onChoose told which route answers a language (for the debug log)
 */
export function byLanguage(
    routes: Map<string, Transcriber>,
    fallback: Transcriber,
    onChoose?: (language: string, routed: boolean) => void,
): Transcriber {
    return {
        transcribe(pcm, language) {
            const key = languageKey(language);
            const route = routes.get(key);
            onChoose?.(key, !!route);
            return (route || fallback).transcribe(pcm, language);
        },
    };
}

/** Forms of the first person that show the grammatical gender, as examples for the agent */
const GENDER_EXAMPLES: Record<string, { female: string; male: string }> = {
    ru: {
        female: '«я выключила», «я включила», «я проверила», «я рада»',
        male: '«я выключил», «я включил», «я проверил», «я рад»',
    },
    uk: {
        female: '«я вимкнула», «я увімкнула», «я перевірила», «я рада»',
        male: '«я вимкнув», «я увімкнув», «я перевірив», «я радий»',
    },
    pl: { female: '„wyłączyłam”, „włączyłam”, „sprawdziłam”', male: '„wyłączyłem”, „włączyłem”, „sprawdziłem”' },
    fr: { female: '« je suis prête », « je suis sûre »', male: '« je suis prêt », « je suis sûr »' },
    es: { female: '«estoy segura», «estoy lista»', male: '«estoy seguro», «estoy listo»' },
    it: { female: '«sono sicura», «sono pronta»', male: '«sono sicuro», «sono pronto»' },
    pt: { female: '«estou pronta», «obrigada»', male: '«estou pronto», «obrigado»' },
};

/**
 * What the agent is told about the voice that speaks its answer, so that it uses the matching grammatical gender
 * about itself (Russian "выключила" for a female voice, "выключил" for a male one). A short general rule was not
 * enough in a conversation whose earlier answers used the other gender: the rule names examples in the language
 * and says that it wins over those answers.
 *
 * @param gender female, male or '' (not said)
 * @param language language of the answer (ISO 639-1)
 */
export function genderNote(gender: string, language = ''): string {
    if (gender !== 'female' && gender !== 'male') {
        return '';
    }
    const lang = language.split(/[-_]/)[0].toLowerCase();
    const word = gender === 'female' ? 'feminine' : 'masculine';
    const examples = GENDER_EXAMPLES[lang]?.[gender];
    return [
        `IMPORTANT: your answer is spoken by a ${gender} voice, so you are ${gender === 'female' ? 'a woman' : 'a man'} in this phone call.`,
        `Always speak about yourself in the ${word} grammatical gender${examples ? `, e.g. ${examples}` : ' wherever the language marks it'}.`,
        'This applies even if earlier answers of this conversation used the other gender.',
    ].join(' ');
}

/** Lower case words without punctuation */
export function words(text: string): string[] {
    return text
        .toLowerCase()
        .replace(/ё/g, 'е')
        .split(/[^\p{L}\p{N}']+/u)
        .filter(Boolean);
}

const YES = new Set([
    'ja',
    'jawohl',
    'jo',
    'klar',
    'genau',
    'richtig',
    'okay',
    'ok',
    'yes',
    'yeah',
    'yep',
    'ya',
    'sure',
    'да',
    'ага',
    'конечно',
    'угу',
    'oui',
    'si',
    'sì',
    'sim',
    'tak',
    'так',
    '是',
]);
const NO = new Set(['nein', 'nö', 'no', 'nope', 'нет', 'non', 'nie', 'nee', 'ні', '否']);
const POLITE = new Set(['bitte', 'danke', 'please', 'thanks', 'пожалуйста', 'спасибо']);

/** true when the text is a yes ("ja", "ja bitte", "да, да") and nothing else */
export function isYes(text: string): boolean {
    const w = words(text).filter(x => !POLITE.has(x));
    return w.length > 0 && w.every(x => YES.has(x));
}

/** true when the text is a no and nothing else */
export function isNo(text: string): boolean {
    const w = words(text).filter(x => !POLITE.has(x));
    return w.length > 0 && w.every(x => NO.has(x));
}

const GOODBYE = [
    // also without "auf": speech recognition makes "auch wiedersehen" of a quick "auf Wiedersehen"
    /\bwieder(hö|ho)ren\b/,
    /\bwiedersehen\b/,
    /\btsch(ü|u)ss?\b/,
    /\bciao\b/,
    /\b(good ?)?bye\b/,
    /\bdas wars?\b/,
    /\bdas war'?s\b/,
    /\bthat'?s all\b/,
    /(^|\s)пока(\s|$)/,
    /до свидания/,
    /всего (доброго|хорошего)/,
    /(^|\s)это вс[её](\s|$)/,
];

/** true for a short phrase that ends the call ("Tschüss", "auf Wiederhören", "пока") */
export function isGoodbye(text: string): boolean {
    const w = words(text);
    if (!w.length || w.length > 6) {
        return false;
    }
    const t = ` ${w.join(' ')} `.replace(/ё/g, 'е');
    return GOODBYE.some(re => re.test(t));
}

/** What the phone says itself, per language */
export interface Phrases {
    greeting: string;
    notUnderstood: string;
    failed: string;
    goodbye: string;
    yes: string;
    no: string;
    /** Asks for the PIN on the keypad */
    pinPrompt: string;
    /** The PIN was wrong, asks again */
    pinWrong: string;
    /** No more tries */
    pinLocked: string;
    /** Start of an outgoing call to talk with the agent, when there is no own text */
    callIntro: string;
    /** Offer of an outgoing call: 1 talks with the agent, 2 declines */
    agentOffer: string;
    /** The PIN prompt without the greeting in front (the person has been greeted already) */
    pinOnly: string;
    /** Greeting by the time of day */
    morning: string;
    day: string;
    evening: string;
    /** Start of a call to a known person: {hello} and {name} are replaced */
    introNamed: string;
    /** Greeting of the agent for a known person */
    greetingNamed: string;
    /** The conversation partner does not know the language of the call */
    languageUnsupported: string;
    /** A script handed the call to the agent, but no PIN is set */
    noPinSet: string;
    /** A script lets the caller listen to the answering machine with the PIN, but none is set */
    noPinMailbox: string;
    /** Answering machine: greeting before the beep */
    voicemailGreeting: string;
    /** Answering machine: after the message */
    voicemailThanks: string;
    /** Answering machine with the agent: its first words */
    voicemailAgentGreeting: string;
    /** Notice of a new message: {who} and {seconds} are replaced */
    voicemailNotice: string;
    /** A caller without number */
    unknownCaller: string;
    /** Into a running call, before it is ended for an important one */
    interrupted: string;
    /** Alarm without an own text: {name} and {value} are replaced */
    alarmText: string;
    /** After the text of an alarm */
    alarmConfirm: string;
    /** The same with one key only, {key} = the digit */
    alarmConfirmKey: string;
    alarmConfirmed: string;
    /** To the messenger: {text} is replaced, in the second one also {error} */
    notConfirmed: string;
    notCalled: string;
    /** To the messenger: {time} and {error} are replaced */
    registrationLost: string;
    registrationBack: string;
    /** Listening to the answering machine on the phone */
    mailbox: {
        /** For the name of the month */
        locale: string;
        /** Offer in the greeting of the conversation */
        offer: string;
        /** After the key for the agent: the caller can speak now */
        listening: string;
        /** {n} new messages */
        count: string;
        /** {n}, {who} and {when} are replaced */
        message: string;
        today: string;
        yesterday: string;
        /** {date} is replaced */
        date: string;
        /** {day}, {h} and {m} are replaced */
        time: string;
        /** The keys, said once after the first message */
        keys: string;
        deleted: string;
        unavailable: string;
        noNew: string;
        noMore: string;
        noMoreOld: string;
        offerOld: string;
        offerAgent: string;
        /** Started by a script: the keys with the star key back instead of 9 */
        keysBack: string;
        /** Started by a script: at the end */
        offerBack: string;
        /** Started by a script, the caller can be called back */
        keysBackCall: string;
        /** Calling back: nobody answered */
        noAnswer: string;
    };
}

const PHRASES: Record<string, Phrases> = {
    de: {
        greeting: 'Hallo, hier ist ioBroker. Was kann ich für dich tun?',
        notUnderstood: 'Das habe ich nicht verstanden. Bitte noch einmal.',
        failed: 'Das hat leider nicht geklappt. Bitte versuche es noch einmal.',
        goodbye: 'Auf Wiederhören.',
        yes: 'ja',
        no: 'nein',
        pinPrompt: 'Hallo, hier ist ioBroker. Bitte gib deine PIN ein und drücke die Raute.',
        pinWrong: 'Die PIN ist falsch. Bitte noch einmal.',
        pinLocked: 'Die PIN ist falsch. Auf Wiederhören.',
        callIntro: 'Hallo, hier ist ioBroker.',
        agentOffer: 'Drücke die 1, um mit dem Assistenten zu sprechen, oder die 2, um den Anruf abzulehnen.',
        pinOnly: 'Bitte gib deine PIN ein und drücke die Raute.',
        morning: 'Guten Morgen',
        day: 'Guten Tag',
        evening: 'Guten Abend',
        introNamed: '{hello}, {name}, hier ist ioBroker.',
        greetingNamed: '{name}, was kann ich für dich tun?',
        languageUnsupported: 'Am Telefon verstehe ich nur Deutsch und Englisch. Auf Wiederhören.',
        noPinSet: 'Die Steuerung ist ohne PIN nicht freigegeben. Auf Wiederhören.',
        noPinMailbox: 'Der Anrufbeantworter ist ohne PIN nicht freigegeben.',
        voicemailGreeting:
            'Hallo, im Moment ist leider niemand erreichbar. Bitte hinterlassen Sie nach dem Ton eine Nachricht mit Ihrem Namen und Ihrer Rückrufnummer.',
        voicemailThanks: 'Vielen Dank für Ihre Nachricht. Auf Wiederhören.',
        voicemailAgentGreeting:
            'Hallo, hier ist der KI-Anrufbeantworter, im Moment ist leider niemand erreichbar. Ich nehme gern eine Nachricht auf, das Gespräch wird aufgezeichnet. Mit wem spreche ich?',
        voicemailNotice: 'Neue Nachricht auf dem Anrufbeantworter von {who} ({seconds} s)',
        unknownCaller: 'unbekannt',
        interrupted: 'Eine wichtige Meldung muss durchgegeben werden. Dieses Gespräch wird jetzt beendet.',
        alarmText: 'Achtung: {name}, Wert {value}.',
        alarmConfirm: 'Zum Bestätigen drücke eine beliebige Taste.',
        alarmConfirmKey: 'Zum Bestätigen drücke die {key}.',
        alarmConfirmed: 'Danke, bestätigt.',
        notConfirmed: '⚠️ Am Telefon hat niemand bestätigt: {text}',
        notCalled: '⚠️ Der Anruf war nicht möglich ({error}): {text}',
        registrationLost:
            '⚠️ Das Telefon ist seit {time} nicht angemeldet ({error}). Alarme per Anruf sind im Moment nicht möglich.',
        registrationBack: '✅ Das Telefon ist wieder angemeldet.',
        mailbox: {
            locale: 'de-DE',
            offer: 'Für den Anrufbeantworter drücke die 3, für den Assistenten die 9.',
            listening: 'Ich höre.',
            count: 'Neue Nachrichten auf dem Anrufbeantworter: {n}.',
            message: 'Nachricht {n}, von {who}, {when}.',
            today: 'heute',
            yesterday: 'gestern',
            date: 'am {date}',
            time: '{day} um {h} Uhr {m}',
            keys: 'Wiederholen mit der 1, weiter mit der 2, löschen mit der 5, zum Assistenten mit der 9.',
            deleted: 'Gelöscht.',
            unavailable: 'Die Aufnahme ist nicht verfügbar.',
            noNew: 'Es gibt keine neuen Nachrichten.',
            noMore: 'Keine weiteren neuen Nachrichten.',
            noMoreOld: 'Das waren alle Nachrichten.',
            offerOld: 'Für die alten Nachrichten drücke die 1.',
            offerAgent: 'Für den Assistenten drücke die 9, oder lege einfach auf.',
            keysBack: 'Wiederholen mit der 1, weiter mit der 2, löschen mit der 5, zurück mit der Sterntaste.',
            offerBack: 'Zurück mit der Sterntaste.',
            keysBackCall:
                'Wiederholen mit der 1, weiter mit der 2, zurückrufen mit der 3, löschen mit der 5, zurück mit der Sterntaste.',
            noAnswer: 'Es hat niemand abgenommen.',
        },
    },
    en: {
        greeting: 'Hello, this is ioBroker. What can I do for you?',
        notUnderstood: 'I did not understand that. Please say it again.',
        failed: 'Sorry, that did not work. Please try again.',
        goodbye: 'Goodbye.',
        yes: 'yes',
        no: 'no',
        pinPrompt: 'Hello, this is ioBroker. Please enter your PIN and press the hash key.',
        pinWrong: 'The PIN is wrong. Please try again.',
        pinLocked: 'The PIN is wrong. Goodbye.',
        callIntro: 'Hello, this is ioBroker.',
        agentOffer: 'Press 1 to talk to the assistant, or 2 to decline the call.',
        pinOnly: 'Please enter your PIN and press the hash key.',
        morning: 'Good morning',
        day: 'Good afternoon',
        evening: 'Good evening',
        introNamed: '{hello}, {name}, this is ioBroker.',
        greetingNamed: '{name}, what can I do for you?',
        languageUnsupported: 'On the phone I understand only German and English. Goodbye.',
        noPinSet: 'Control is not allowed without a PIN. Goodbye.',
        noPinMailbox: 'The answering machine is not available without a PIN.',
        voicemailGreeting:
            'Hello, nobody can take your call right now. Please leave a message with your name and number after the tone.',
        voicemailThanks: 'Thank you for your message. Goodbye.',
        voicemailAgentGreeting:
            'Hello, this is the AI answering machine, nobody can take your call right now. I will gladly take a message, this call is recorded. Who am I speaking with?',
        voicemailNotice: 'New message on the answering machine from {who} ({seconds} s)',
        unknownCaller: 'unknown',
        interrupted: 'An important message has to go out. This call is ended now.',
        alarmText: 'Attention: {name}, value {value}.',
        alarmConfirm: 'Press any key to confirm.',
        alarmConfirmKey: 'Press {key} to confirm.',
        alarmConfirmed: 'Thank you, confirmed.',
        notConfirmed: '⚠️ Nobody confirmed on the phone: {text}',
        notCalled: '⚠️ The call was not possible ({error}): {text}',
        registrationLost:
            '⚠️ The phone has not been registered since {time} ({error}). Alarms by phone are not possible at the moment.',
        registrationBack: '✅ The phone is registered again.',
        mailbox: {
            locale: 'en-GB',
            offer: 'For the answering machine press 3, for the assistant press 9.',
            listening: 'I am listening.',
            count: 'New messages on the answering machine: {n}.',
            message: 'Message {n}, from {who}, {when}.',
            today: 'today',
            yesterday: 'yesterday',
            date: 'on {date}',
            time: '{day} at {h}:{m}',
            keys: 'Press 1 to repeat, 2 for the next one, 5 to delete, 9 for the assistant.',
            deleted: 'Deleted.',
            unavailable: 'The recording is not available.',
            noNew: 'There are no new messages.',
            noMore: 'No more new messages.',
            noMoreOld: 'Those were all messages.',
            offerOld: 'For the old messages press 1.',
            offerAgent: 'For the assistant press 9, or just hang up.',
            keysBack: 'Press 1 to repeat, 2 for the next one, 5 to delete, the star key to go back.',
            offerBack: 'To go back press the star key.',
            keysBackCall:
                'Press 1 to repeat, 2 for the next one, 3 to call back, 5 to delete, the star key to go back.',
            noAnswer: 'Nobody answered.',
        },
    },
    ru: {
        greeting: 'Здравствуйте, это ioBroker. Чем могу помочь?',
        notUnderstood: 'Я не понял. Повторите, пожалуйста.',
        failed: 'К сожалению, не получилось. Попробуйте ещё раз.',
        goodbye: 'До свидания.',
        yes: 'да',
        no: 'нет',
        pinPrompt: 'Здравствуйте, это ioBroker. Введите ПИН-код и нажмите решётку.',
        pinWrong: 'Неверный ПИН-код. Попробуйте ещё раз.',
        pinLocked: 'Неверный ПИН-код. До свидания.',
        callIntro: 'Здравствуйте, это ioBroker.',
        agentOffer: 'Нажмите 1, чтобы поговорить с ассистентом, или 2, чтобы отклонить звонок.',
        pinOnly: 'Введите ПИН-код и нажмите решётку.',
        morning: 'Доброе утро',
        day: 'Добрый день',
        evening: 'Добрый вечер',
        introNamed: '{hello}, {name}, это ioBroker.',
        greetingNamed: '{name}, чем могу помочь?',
        languageUnsupported: 'По телефону я понимаю только немецкий и английский. До свидания.',
        noPinSet: 'Управление без PIN-кода не разрешено. До свидания.',
        noPinMailbox: 'Автоответчик без PIN-кода недоступен.',
        voicemailGreeting:
            'Здравствуйте, сейчас никто не может ответить. Пожалуйста, оставьте после сигнала сообщение со своим именем и номером телефона.',
        voicemailThanks: 'Спасибо за сообщение. До свидания.',
        voicemailAgentGreeting:
            'Здравствуйте, это автоответчик с искусственным интеллектом, сейчас никто не может ответить. Я приму сообщение, разговор записывается. С кем я говорю?',
        voicemailNotice: 'Новое сообщение на автоответчике от {who} ({seconds} с)',
        unknownCaller: 'неизвестный номер',
        interrupted: 'Нужно передать важное сообщение. Этот разговор сейчас завершится.',
        alarmText: 'Внимание: {name}, значение {value}.',
        alarmConfirm: 'Для подтверждения нажмите любую клавишу.',
        alarmConfirmKey: 'Для подтверждения нажмите клавишу {key}.',
        alarmConfirmed: 'Спасибо, подтверждено.',
        notConfirmed: '⚠️ По телефону никто не подтвердил: {text}',
        notCalled: '⚠️ Позвонить не удалось ({error}): {text}',
        registrationLost: '⚠️ Телефон не зарегистрирован с {time} ({error}). Тревоги по телефону сейчас невозможны.',
        registrationBack: '✅ Телефон снова зарегистрирован.',
        mailbox: {
            locale: 'ru-RU',
            offer: 'Чтобы прослушать автоответчик, нажмите 3, чтобы перейти к помощнику, нажмите 9.',
            listening: 'Слушаю вас.',
            count: 'Новых сообщений на автоответчике: {n}.',
            message: 'Сообщение {n}, {who}, {when}.',
            today: 'сегодня',
            yesterday: 'вчера',
            date: '{date}',
            time: '{day} в {h}:{m}',
            keys: 'Повторить — 1, дальше — 2, удалить — 5, перейти к помощнику — 9.',
            deleted: 'Удалено.',
            unavailable: 'Запись недоступна.',
            noNew: 'Новых сообщений нет.',
            noMore: 'Больше новых сообщений нет.',
            noMoreOld: 'Это были все сообщения.',
            offerOld: 'Чтобы прослушать старые, нажмите 1.',
            offerAgent: 'Чтобы перейти к помощнику, нажмите 9, или просто положите трубку.',
            keysBack: 'Повторить — 1, дальше — 2, удалить — 5, назад — звёздочка.',
            offerBack: 'Чтобы вернуться, нажмите звёздочку.',
            keysBackCall: 'Повторить — 1, дальше — 2, перезвонить — 3, удалить — 5, назад — звёздочка.',
            noAnswer: 'Никто не ответил.',
        },
    },
};

/** The phrases of a language; English for a language without its own */
export function phrasesFor(language: string): Phrases {
    return PHRASES[language] || PHRASES.en;
}

/** Good morning (until 11), good day (until 18) or good evening, by the local hour */
export function helloFor(language: string, hour = new Date().getHours()): string {
    const p = phrasesFor(language);
    return hour >= 4 && hour < 11 ? p.morning : hour >= 11 && hour < 18 ? p.day : p.evening;
}

/** "Good evening, Alex, this is ioBroker." — or the plain start without a name */
export function introFor(language: string, name?: string, hour?: number): string {
    const p = phrasesFor(language);
    return name ? p.introNamed.replace('{hello}', helloFor(language, hour)).replace('{name}', name) : p.callIntro;
}

/** The greeting of the agent: with the name of a known person */
export function greetingFor(language: string, name?: string): string {
    const p = phrasesFor(language);
    return name ? p.greetingNamed.replace('{name}', name) : p.greeting;
}

/** The speech recognition a language of the table "Voices per language" chooses */
export interface SttRow {
    language: string;
    provider: SpeechProvider;
}

/**
 * The speech recognition per language from the table "Voices per language" (column stt): rows with a language code
 * and a provider; empty = the speech recognition of the settings. The first row of a language wins.
 *
 * @param rows native.ttsVoices
 */
export function sttRowsOf(rows: unknown): SttRow[] {
    if (!Array.isArray(rows)) {
        return [];
    }
    const seen = new Set<string>();
    const out: SttRow[] = [];
    for (const r of rows as Array<Record<string, unknown>>) {
        const language = languageKey(typeof r?.language === 'string' ? r.language : '');
        const provider = typeof r?.stt === 'string' ? r.stt : '';
        if (!language || seen.has(language)) {
            continue;
        }
        seen.add(language); // a row without stt still takes the language: the speech recognition of the settings
        if (provider === 'voice' || provider === 'openrouter' || provider === 'openai') {
            out.push({ language, provider });
        }
    }
    return out;
}
