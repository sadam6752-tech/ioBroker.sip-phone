/*
 * Alarms without a script: the rows of the table "Alarms" and the watch over their states. An alarm goes off when its
 * condition becomes true, not while it stays true, and never for what was already so when the adapter started.
 */

import type { Phrases } from './speech';
import type { Logger, Timers } from './types';

const CONDITIONS = ['true', 'false', 'eq', 'ne', 'gt', 'lt', 'change'] as const;
export type AlarmCondition = (typeof CONDITIONS)[number];

/** One row of the table "Alarms" */
export interface Alarm {
    state: string;
    condition: AlarmCondition;
    /** For eq, ne, gt and lt */
    value: string;
    /** The condition must last this long first */
    holdSec: number;
    /** '' = "{name}: {value}" in the language of the system */
    text: string;
    /** Numbers or names of contacts, in this order */
    to: string[];
    /** Somebody must press a key, else the next number is called */
    confirm: boolean;
    /** The digit that confirms, '' = any key */
    confirmKey: string;
    /** Interrupts a running call */
    priority: boolean;
    /** At most one alarm in this time */
    pauseMin: number;
}

type Value = unknown;

function num(v: unknown, max: number, def: number): number {
    const n = Number(v);
    return v === '' || v === null || v === undefined || !Number.isFinite(n) ? def : Math.max(0, Math.min(max, n));
}

/**
 * The rows with a state and somebody to call, without the rows switched off.
 */
export function alarmsOf(rows: unknown): Alarm[] {
    if (!Array.isArray(rows)) {
        return [];
    }
    const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
    return (rows as Array<Record<string, unknown>>)
        .filter(r => r && r.active !== false && text(r.state))
        .map(r => ({
            state: text(r.state),
            condition: CONDITIONS.find(c => c === r.condition) || 'true',
            value: text(r.value),
            holdSec: num(r.holdSec, 86_400, 0),
            text: text(r.text),
            to: text(r.to)
                .split(/[,;\n]/)
                .map(t => t.trim())
                .filter(Boolean),
            confirm: r.confirm !== false,
            confirmKey: /^\d$/.test(text(r.confirmKey)) ? text(r.confirmKey) : '',
            priority: r.priority !== false,
            pauseMin: num(r.pauseMin, 1440, 5),
        }))
        .filter(a => a.to.length);
}

function isOn(v: Value): boolean {
    if (typeof v === 'string') {
        return ['true', 'on', '1'].includes(v.trim().toLowerCase());
    }
    return v === true || (typeof v === 'number' && v !== 0);
}

/** A number, also with a decimal comma; null for anything else */
function numberOf(v: Value): number | null {
    if (typeof v === 'number') {
        return v;
    }
    const s = typeof v === 'string' ? v.trim().replace(',', '.') : '';
    return s && Number.isFinite(Number(s)) ? Number(s) : null;
}

function same(v: Value, wanted: string): boolean {
    if (typeof v === 'boolean') {
        return v === isOn(wanted);
    }
    const a = numberOf(v);
    const b = numberOf(wanted);
    if (a !== null && b !== null) {
        return a === b;
    }
    return String(v).trim().toLowerCase() === wanted.toLowerCase();
}

/**
 * true when a value meets the condition of an alarm; "change" is decided by the watch.
 */
export function matches(a: Pick<Alarm, 'condition' | 'value'>, v: Value): boolean {
    if (v === null || v === undefined) {
        return false;
    }
    const n = numberOf(v);
    const limit = numberOf(a.value);
    switch (a.condition) {
        case 'true':
            return isOn(v);
        case 'false':
            return !isOn(v);
        case 'eq':
            return same(v, a.value);
        case 'ne':
            return !same(v, a.value);
        case 'gt':
            return n !== null && limit !== null && n > limit;
        case 'lt':
            return n !== null && limit !== null && n < limit;
        default:
            return false;
    }
}

interface Watched {
    alarm: Alarm;
    /** The condition is met */
    on: boolean;
    value: Value;
    /** Waits for holdSec, or for the end of the pause */
    timer: unknown;
    last: number;
}

/** Watches the states of the alarms. */
export class AlarmWatch {
    private readonly rows: Watched[];

    constructor(
        alarms: Alarm[],
        private readonly o: { timers: Timers; log: Logger; fire: (alarm: Alarm, value: unknown) => void },
    ) {
        this.rows = alarms.map(alarm => ({ alarm, on: false, value: undefined, timer: null, last: 0 }));
    }

    /** The states to subscribe */
    get states(): string[] {
        return [...new Set(this.rows.map(r => r.alarm.state))];
    }

    /** The value at the start: known, but no alarm */
    seed(id: string, value: Value): void {
        for (const r of this.of(id)) {
            r.value = value;
            r.on = matches(r.alarm, value);
            if (r.on) {
                this.o.log.info(`Alarm for ${id}: already so at the start, no call`);
            }
        }
    }

    /** A new value */
    update(id: string, value: Value): void {
        for (const r of this.of(id)) {
            const before = r.value;
            r.value = value;
            if (r.alarm.condition === 'change') {
                if (value !== null && value !== undefined && value !== before) {
                    this.ring(r);
                }
                continue;
            }
            const on = matches(r.alarm, value);
            if (on === r.on) {
                continue;
            }
            r.on = on;
            this.clear(r);
            if (on && r.alarm.holdSec > 0) {
                r.timer = this.o.timers.setTimeout(() => this.ring(r), r.alarm.holdSec * 1000);
            } else if (on) {
                this.ring(r);
            }
        }
    }

    stop(): void {
        this.rows.forEach(r => this.clear(r));
    }

    private of(id: string): Watched[] {
        return this.rows.filter(r => r.alarm.state === id);
    }

    private clear(r: Watched): void {
        this.o.timers.clearTimeout(r.timer);
        r.timer = null;
    }

    /** The alarm now, or at the end of the pause after the last one when the condition is still met */
    private ring(r: Watched): void {
        this.clear(r);
        const rest = r.last ? r.last + r.alarm.pauseMin * 60_000 - Date.now() : 0;
        if (rest > 0) {
            this.o.log.info(`Alarm for ${r.alarm.state}: again within ${r.alarm.pauseMin} min, waiting`);
            r.timer = this.o.timers.setTimeout(() => this.ring(r), rest);
            return;
        }
        r.last = Date.now();
        this.o.fire(r.alarm, r.value);
    }
}

/**
 * The text of an alarm with {name} and {value} replaced.
 */
export function fillText(text: string, o: { name: string; value: string }): string {
    return text.replace(/\{(name|value)\}/g, (_, key: 'name' | 'value') => o[key]).trim();
}

/**
 * How an alarm is confirmed: what is said after its text, and the keys that count.
 *
 * @param key the digit, '' = any key
 * @param words the phrases in the language of the call
 */
export function confirmation(
    key: string,
    words: Pick<Phrases, 'alarmConfirm' | 'alarmConfirmKey'>,
): { say: string; answers?: Record<string, string> } {
    return key
        ? { say: words.alarmConfirmKey.replace('{key}', key), answers: { [key]: 'confirmed' } }
        : { say: words.alarmConfirm };
}
