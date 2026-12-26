/*
 * The PIN before an incoming call reaches the AI agent. The caller number can be faked, so a rule can ask for a PIN
 * typed on the keypad (never spoken: speech can be overheard and is not recognised reliably). Wrong PINs are counted
 * per caller number and in total; past the limit further calls are not let through for a while.
 */

import { timingSafeEqual } from 'node:crypto';
import type { Call } from './call';
import type { Timers } from './types';

/** Tries per call */
export const PIN_TRIES = 3;
/** Wrong PINs of one caller number within the window before it is locked */
export const LOCK_PER_NUMBER = 5;
/** Wrong PINs of all callers within the window before every PIN call is locked */
export const LOCK_TOTAL = 10;
/** Window and lock time */
export const LOCK_MS = 60 * 60 * 1000;

/** A PIN of the settings: 4 to 12 digits; '' = none set, null = not usable */
export function pinOf(v: unknown): string | null {
    const pin = typeof v === 'string' ? v.trim() : '';
    if (!pin) {
        return '';
    }
    return /^\d{4,12}$/.test(pin) ? pin : null;
}

/** Compares in constant time */
export function samePin(given: string, pin: string): boolean {
    const a = Buffer.from(given);
    const b = Buffer.from(pin);
    return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Counts wrong PINs and says whether a caller is locked.
 */
export class PinGuard {
    private readonly wrong: Array<{ at: number; number: string }> = [];

    constructor(private readonly now: () => number = Date.now) {}

    private recent(): Array<{ at: number; number: string }> {
        const from = this.now() - LOCK_MS;
        while (this.wrong.length && this.wrong[0].at < from) {
            this.wrong.shift();
        }
        return this.wrong;
    }

    /** Why a caller may not try now: 'number' (this number), 'all' (too many wrong PINs in total), '' = may try */
    locked(number: string): '' | 'number' | 'all' {
        const recent = this.recent();
        if (recent.length >= LOCK_TOTAL) {
            return 'all';
        }
        const key = number || 'anonymous';
        return recent.filter(w => w.number === key).length >= LOCK_PER_NUMBER ? 'number' : '';
    }

    /** A wrong PIN of a caller */
    failed(number: string): void {
        this.wrong.push({ at: this.now(), number: number || 'anonymous' });
    }
}

/** Pause after the last digit that ends an entry without # */
export const DIGIT_PAUSE_MS = 4000;

/**
 * Digits typed on the keypad until #, or until a pause after the last digit; '' when nothing came in time. The
 * entry does not end by the length of the PIN: that would tell a caller how long it is.
 *
 * @param call the call
 * @param timers the adapter's timers
 * @param o what to wait for
 * @param o.timeoutMs time for the first digit
 * @param o.pauseMs pause after a digit that ends the entry
 */
export function readDigits(call: Call, timers: Timers, o: { timeoutMs: number; pauseMs?: number }): Promise<string> {
    return new Promise(resolve => {
        let digits = '';
        let done = false;
        let timer: unknown = null;
        const handlers: { digit: (d: string) => void; end: () => void } = {
            digit: () => undefined,
            end: () => undefined,
        };
        const finish = (): void => {
            if (done) {
                return;
            }
            done = true;
            call.off('dtmf', handlers.digit);
            call.off('end', handlers.end);
            timers.clearTimeout(timer);
            resolve(digits);
        };
        const restartTimer = (ms: number): void => {
            timers.clearTimeout(timer);
            timer = timers.setTimeout(finish, ms);
        };
        handlers.digit = (d: string): void => {
            if (d === '#') {
                // a # with nothing typed (pressed twice, or while the prompt plays) is not a try
                if (digits) {
                    finish();
                }
                return;
            }
            if (d === '*') {
                digits = ''; // start again
                restartTimer(o.timeoutMs);
                return;
            }
            digits = (digits + d).slice(-20);
            restartTimer(o.pauseMs ?? DIGIT_PAUSE_MS);
        };
        handlers.end = finish;
        call.on('dtmf', handlers.digit);
        call.on('end', handlers.end);
        restartTimer(o.timeoutMs);
    });
}

/**
 * Asks for the PIN: up to PIN_TRIES times. Digits typed while the prompt is still playing count.
 *
 * @returns ok, wrong (all tries used), or ended (hung up)
 */
export async function askPin(
    call: Call,
    deps: { timers: Timers; say(text: string): Promise<void> },
    o: { pin: string; prompt: string; wrong: string; timeoutMs?: number; pauseMs?: number; onWrong?: () => void },
): Promise<'ok' | 'wrong' | 'ended'> {
    // the digits of the PIN (wrong tries too) stay out of call.dtmf and the states
    call.secretDigits = true;
    try {
        for (let i = 0; i < PIN_TRIES; i++) {
            const entry = readDigits(call, deps.timers, { timeoutMs: o.timeoutMs ?? 20_000, pauseMs: o.pauseMs });
            await deps.say(i === 0 ? o.prompt : o.wrong);
            const given = await entry;
            if (call.state !== 'connected') {
                return 'ended';
            }
            if (samePin(given, o.pin)) {
                return 'ok';
            }
            if (given) {
                o.onWrong?.(); // only typed PINs count for the lock, not a try without digits
            }
        }
        return 'wrong';
    } finally {
        call.secretDigits = false;
    }
}

/**
 * The agent may not switch off the PIN, neither of the calls it makes (agentPin: false) nor of a call it routes
 * (pin: false): that is the decision of a person, in a script or in the settings. Removes the field from a message of
 * the agent instance.
 *
 * @param m - The message of sendTo (changed in place)
 * @param from - obj.from of the message, e.g. system.adapter.pi-agent.0
 * @param agentInstance - The agent instance of the settings
 * @returns true when one of the fields was removed
 */
export function keepPinForAgent(m: Record<string, unknown>, from: string | undefined, agentInstance: string): boolean {
    if (!agentInstance || String(from || '') !== `system.adapter.${agentInstance}`) {
        return false;
    }
    let removed = false;
    for (const field of ['agentPin', 'pin']) {
        if (m[field] === false) {
            delete m[field];
            removed = true;
        }
    }
    return removed;
}
