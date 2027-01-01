/*
 * The answering machine: record the message of a caller after the greeting and the beep, keep the list of the
 * messages (newest first, at most a given number), and the names of their files.
 */

import { concat, RATE, silence, tone } from './audio/pcm';
import { Vad } from './audio/vad';
import type { Call } from './call';
import type { Timers } from './types';

/** One message on the answering machine */
export interface VoicemailMessage {
    id: string;
    /** Start of the call (ms) */
    time: number;
    number: string;
    name: string;
    /** Length of the recording */
    seconds: number;
    /** What the speech recognition heard (recording), or the conversation (agent) */
    text: string;
    /** Summary of the agent ('' when recorded) */
    summary: string;
    /** File in the file storage of the instance, e.g. voicemail/2026-12-23_19-30-05_0170123.wav */
    file: string;
    /** recording or agent */
    mode: 'record' | 'agent';
    /** Not marked as heard yet */
    unread: boolean;
}

export interface Recording {
    pcm: Int16Array;
    /** Milliseconds of speech in it; 0 = the caller said nothing */
    speechMs: number;
}

/** Lowest level that counts as speech: strangers often speak quietly on a mobile phone (default of the VAD: 400) */
export const MIN_LEVEL = 200;
/** Less speech than this is a click or a cough, not a message */
export const MIN_SPEECH_MS = 250;

/** Finds the speech in a recording */
function recordingVad(): Vad {
    return new Vad({ endSilenceMs: 1000, maxPhraseMs: 600_000, minLevel: MIN_LEVEL });
}

/**
 * The agent that may talk to strangers: only an instance of its own, never the one of the household (the caller
 * types no PIN here, and an instruction is no protection against somebody who talks the agent into something).
 *
 * @returns '' when there is none: the message is recorded instead
 */
export function strangersAgent(voicemailAgent: unknown, householdAgent: unknown): string {
    const own = typeof voicemailAgent === 'string' ? voicemailAgent.trim() : '';
    const household = (typeof householdAgent === 'string' && householdAgent.trim()) || 'pi-agent.0';
    return own && own !== household ? own : '';
}

/** The beep after the greeting */
export function beep(): Int16Array {
    return concat(silence(150), tone(1000, 400, 0.25), silence(100));
}

/**
 * Records what the caller says until they hang up, press #, stop talking for silenceSec, or maxSec is reached.
 * The silence at the end is cut off (one second is kept).
 */
export function recordMessage(
    call: Call,
    o: { timers: Timers; maxSec: number; silenceSec: number },
): Promise<Recording> {
    const rtp = call.rtp;
    if (!rtp || call.state !== 'connected') {
        return Promise.resolve({ pcm: new Int16Array(0), speechMs: 0 });
    }
    return new Promise(resolve => {
        const frames: Int16Array[] = [];
        const vad = recordingVad();
        let samples = 0;
        /** Samples up to the end of the last speech */
        let lastSpeechEnd = 0;
        const maxSamples = Math.max(5, o.maxSec) * RATE;
        const silenceSamples = Math.max(2, o.silenceSec) * RATE;
        let timer: unknown = null;
        let done = false;
        const handlers: { audio?: (f: Int16Array) => void; digit?: (d: string) => void } = {};
        const finish = (): void => {
            if (done) {
                return;
            }
            done = true;
            o.timers.clearTimeout(timer);
            if (handlers.audio) {
                rtp.removeListener('audio', handlers.audio);
            }
            if (handlers.digit) {
                call.removeListener('dtmf', handlers.digit);
            }
            call.removeListener('end', finish);
            const keep = Math.min(samples, lastSpeechEnd + RATE);
            const all = join(frames);
            resolve({
                pcm: all.subarray(0, vad.speechMs ? keep : 0),
                speechMs: vad.speechMs,
            });
        };
        handlers.audio = (frame: Int16Array): void => {
            frames.push(frame);
            samples += frame.length;
            vad.push(frame);
            if (vad.speaking) {
                lastSpeechEnd = samples;
            }
            if (samples >= maxSamples || samples - lastSpeechEnd >= silenceSamples) {
                finish();
            }
        };
        handlers.digit = (d: string): void => {
            if (d === '#') {
                finish();
            }
        };
        rtp.on('audio', handlers.audio);
        call.on('dtmf', handlers.digit);
        call.once('end', finish);
        // no audio at all (the stream stopped): end anyway
        timer = o.timers.setTimeout(finish, (Math.max(5, o.maxSec) + 5) * 1000);
    });
}

/**
 * Collects everything the caller says during a conversation (agent mode), up to maxSec.
 *
 * @returns stop() gives the recording and ends the collecting
 */
export function captureAudio(call: Call, maxSec: number): { stop(): Int16Array } {
    const frames: Int16Array[] = [];
    let samples = 0;
    const maxSamples = Math.max(5, maxSec) * RATE;
    const onAudio = (frame: Int16Array): void => {
        if (samples < maxSamples) {
            frames.push(frame);
            samples += frame.length;
        }
    };
    call.rtp?.on('audio', onAudio);
    return {
        stop(): Int16Array {
            call.rtp?.removeListener('audio', onAudio);
            return join(frames);
        },
    };
}

/**
 * Milliseconds of speech in a recording (frames the phrase detector counts as speech).
 */
export function speechMsOf(pcm: Int16Array): number {
    const vad = recordingVad();
    const frame = RATE / 50; // 20 ms
    for (let i = 0; i + frame <= pcm.length; i += frame) {
        vad.push(pcm.subarray(i, i + frame));
    }
    return vad.speechMs;
}

/**
 * The file name of a message: date and time (local) and the caller number. Without the * and # of internal numbers
 * (**611): Windows does not allow * in file names, and # ends the path of a URL.
 */
export function messageFile(time: number, number: string): string {
    const d = new Date(time);
    const p = (n: number): string => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
    const who = String(number || 'anonymous').replace(/[^0-9a-zA-Z+]/g, '') || 'anonymous';
    return `voicemail/${stamp}_${who}.wav`;
}

/**
 * The list of messages from a state value; wrong entries are left out.
 */
export function messagesOf(value: unknown): VoicemailMessage[] {
    let list: unknown = value;
    if (typeof value === 'string') {
        try {
            list = JSON.parse(value);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter(
        (m): m is VoicemailMessage => !!m && typeof m === 'object' && typeof (m as VoicemailMessage).id === 'string',
    );
}

/**
 * Adds a message at the front and keeps at most keep messages.
 *
 * @returns the new list and the messages that fell out (their files are deleted)
 */
export function addMessage(
    list: VoicemailMessage[],
    message: VoicemailMessage,
    keep: number,
): { list: VoicemailMessage[]; removed: VoicemailMessage[] } {
    const all = [message, ...list.filter(m => m.id !== message.id)];
    const max = Math.max(1, keep);
    return { list: all.slice(0, max), removed: all.slice(max) };
}

/**
 * Fills in what became known later (text, summary); a message deleted meanwhile stays deleted.
 */
export function updateMessage(
    list: VoicemailMessage[],
    id: string,
    patch: Partial<Pick<VoicemailMessage, 'text' | 'summary'>>,
): VoicemailMessage[] {
    return list.map(m => (m.id === id ? { ...m, ...patch } : m));
}

/**
 * Removes one message by its id, or all with "all".
 */
export function removeMessages(
    list: VoicemailMessage[],
    id: string,
): { list: VoicemailMessage[]; removed: VoicemailMessage[] } {
    const want = String(id || '').trim();
    if (!want) {
        return { list, removed: [] };
    }
    if (want === 'all') {
        return { list: [], removed: list };
    }
    return { list: list.filter(m => m.id !== want), removed: list.filter(m => m.id === want) };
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
