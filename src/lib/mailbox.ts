/*
 * Listening to the answering machine on the phone: the new messages one after the other (oldest first) with caller,
 * date and time, controlled by keys. A message counts as heard when it was played to its end or skipped with the
 * key; after hanging up in the middle it is still new the next time.
 */

import { concat, silence } from './audio/pcm';
import type { Call } from './call';
import { phrasesFor } from './speech';
import type { Logger, Timers } from './types';
import type { VoicemailMessage } from './voicemail';

/** The key that leads from the conversation to the answering machine (1 and 2 mean yes and no there) */
export const MAILBOX_KEY = '3';
/** The key that leads to the agent, from the greeting and from the answering machine */
export const AGENT_KEY = '9';

const REPEAT = '1';
const NEXT = '2';
const DELETE = '5';
/** In the menu at the end: the messages heard before */
const OLD = '1';

export interface MailboxDeps {
    timers: Timers;
    log: Logger;
    speak(text: string, language: string): Promise<Int16Array>;
    /** The recording of a message */
    load(message: VoicemailMessage): Promise<Int16Array>;
    /** All messages, newest first */
    list(): Promise<VoicemailMessage[]>;
    heard(id: string): Promise<void>;
    remove(id: string): Promise<void>;
    /** Started by a script: may the caller of a message be called back with key 3 */
    canCall?(number: string): boolean;
    /** Calls the number and joins both calls; the caller stays on the line after it */
    callBack?(number: string): Promise<'answered' | 'no-answer' | 'ended'>;
}

export interface MailboxOptions {
    language: string;
    /** Pause for a key after a message (ms) */
    keyMs?: number;
    /** Pause for a key after the menu at the end (ms), then goodbye */
    menuMs?: number;
    /** Started by a script: the star key leads back to it instead of 9 to the agent, no goodbye at the end */
    back?: boolean;
}

/** The key that leads back to the script */
const BACK = '*';
/** Started by a script: calls the caller of the message back */
const CALL = '3';

/** "0 1 7 0 1 2": a number is read digit by digit, without the stars of internal numbers */
function spokenNumber(number: string): string {
    return number
        .replace(/[^0-9]/g, '')
        .split('')
        .join(' ');
}

/**
 * When a message came, to be spoken: today, yesterday, or the date, and the time.
 */
export function spokenTime(time: number, language: string, now = Date.now()): string {
    const p = phrasesFor(language).mailbox;
    const d = new Date(time);
    const midnight = (t: Date): number => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
    // rounded: a day of the time change has 23 or 25 hours
    const days = Math.round((midnight(new Date(now)) - midnight(d)) / 86_400_000);
    const day =
        days === 0
            ? p.today
            : days === 1
              ? p.yesterday
              : p.date.replace(
                    '{date}',
                    new Intl.DateTimeFormat(p.locale, { day: 'numeric', month: 'long' }).format(d),
                );
    const minutes = String(d.getMinutes()).padStart(2, '0');
    return p.time.replace('{day}', day).replace('{h}', String(d.getHours())).replace('{m}', minutes);
}

/** "Message 1, from Max, today at 10:21." */
export function announcement(m: VoicemailMessage, index: number, language: string, now?: number): string {
    const phrases = phrasesFor(language);
    return phrases.mailbox.message
        .replace('{n}', String(index))
        .replace('{who}', () => m.name || spokenNumber(m.number) || phrases.unknownCaller)
        .replace('{when}', spokenTime(m.time, language, now));
}

/** What the greeting of the conversation says about the answering machine */
export function mailboxOffer(unread: number, language: string): string {
    const p = phrasesFor(language).mailbox;
    return unread ? `${p.count.replace('{n}', String(unread))} ${p.offer}` : p.offer;
}

/**
 * Plays the messages until the caller hangs up, wants the agent, or presses nothing any more (goodbye).
 *
 * @returns agent = on to the conversation; ended = the call is over
 */
export async function runMailbox(
    call: Call,
    deps: MailboxDeps,
    o: MailboxOptions,
): Promise<'agent' | 'ended' | 'back'> {
    const phrases = phrasesFor(o.language);
    const p = phrases.mailbox;
    /** The key that leaves: 9 to the agent, or the star key back to the script */
    const AGENT = o.back ? BACK : AGENT_KEY;
    const left: 'agent' | 'back' = o.back ? 'back' : 'agent';
    const keysText = o.back ? p.keysBack : p.keys;
    const leaveText = o.back ? p.offerBack : p.offerAgent;
    const connected = (): boolean => call.state === 'connected';
    /** Keys that mean something at the moment, the one that was pressed, and who waits for it */
    const keys = { valid: '', pressed: '', wake: null as (() => void) | null };
    let hinted = false;

    const onDigit = (d: string): void => {
        if (keys.pressed || !keys.valid.includes(d)) {
            return;
        }
        keys.pressed = d;
        call.rtp?.stopPlaying();
        keys.wake?.();
    };
    const onEnd = (): void => keys.wake?.();

    /** Plays audio unless a key was pressed meanwhile (speech takes a moment to be made) */
    const play = async (pcm: Int16Array): Promise<void> => {
        if (!keys.pressed && connected()) {
            await call.rtp?.play(concat(pcm, silence(200)));
        }
    };
    const say = async (text: string): Promise<void> => {
        if (!keys.pressed && connected()) {
            await play(await deps.speak(text, o.language));
        }
    };
    const waitKey = async (ms: number): Promise<string> => {
        if (!keys.pressed && connected()) {
            await new Promise<void>(resolve => {
                const timer = deps.timers.setTimeout(resolve, ms);
                keys.wake = () => {
                    deps.timers.clearTimeout(timer);
                    resolve();
                };
            });
            keys.wake = null;
        }
        return keys.pressed;
    };
    const listenFor = (valid: string): void => {
        keys.valid = valid;
        keys.pressed = '';
    };

    /** Can the caller of this message be called back */
    const callable = (m: VoicemailMessage): boolean =>
        !!(o.back && deps.callBack && deps.canCall && m.number && deps.canCall(m.number));

    /** One message; true = on to the agent */
    const playMessage = async (m: VoicemailMessage, index: number): Promise<boolean> => {
        while (connected()) {
            const canCall = callable(m);
            listenFor(REPEAT + NEXT + DELETE + AGENT + (canCall ? CALL : ''));
            await say(announcement(m, index, o.language));
            let pcm: Int16Array | null = null;
            try {
                pcm = await deps.load(m);
            } catch (e) {
                deps.log.warn(`Answering machine: ${m.file} cannot be played (${(e as Error).message})`);
                await say(p.unavailable);
            }
            if (pcm) {
                await play(pcm);
            }
            if (!connected()) {
                return false; // hung up in the middle: still new
            }
            if (!keys.pressed || keys.pressed === NEXT) {
                await deps.heard(m.id);
            }
            if (!keys.pressed && !hinted) {
                hinted = true;
                await say(canCall ? p.keysBackCall : keysText);
            }
            const key = await waitKey(o.keyMs ?? 3000);
            if (key === REPEAT) {
                continue;
            }
            if (key === CALL && deps.callBack) {
                await deps.heard(m.id);
                listenFor('');
                deps.log.info(`Answering machine: calling back ${m.number}`);
                const result = await deps.callBack(m.number);
                if (result === 'no-answer') {
                    await say(p.noAnswer);
                }
                return false;
            }
            if (key === DELETE) {
                await deps.remove(m.id);
                listenFor('');
                await say(p.deleted);
            }
            return key === AGENT;
        }
        return false;
    };

    call.on('dtmf', onDigit);
    call.on('end', onEnd);
    try {
        const fresh = (await deps.list()).filter(m => m.unread).reverse();
        if (fresh.length) {
            await say(p.count.replace('{n}', String(fresh.length)));
        }
        for (const [i, m] of fresh.entries()) {
            if (await playMessage(m, i + 1)) {
                return left;
            }
        }
        let start = fresh.length ? p.noMore : p.noNew;
        while (connected()) {
            const old = (await deps.list()).filter(m => !m.unread);
            listenFor(old.length ? OLD + AGENT : AGENT);
            await say([start, old.length ? p.offerOld : '', leaveText].filter(Boolean).join(' '));
            const key = await waitKey(o.menuMs ?? 8000);
            if (key === AGENT) {
                return left;
            }
            if (key !== OLD) {
                break;
            }
            for (const [i, m] of old.entries()) {
                if (await playMessage(m, i + 1)) {
                    return left;
                }
            }
            start = p.noMoreOld;
        }
        listenFor('');
        if (o.back) {
            return connected() ? 'back' : 'ended';
        }
        await say(phrases.goodbye);
    } catch (e) {
        if (connected()) {
            deps.log.warn(`Answering machine, call with ${call.number}: ${(e as Error).message}`);
        }
    } finally {
        call.off('dtmf', onDigit);
        call.off('end', onEnd);
    }
    await call.hangup();
    return 'ended';
}
