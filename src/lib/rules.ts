/*
 * The rules for incoming calls and the contacts as they come from the settings.
 */

import { cleanNumber } from './policy';
import type { Contact, IncomingRule } from './phone';

const ACTIONS = ['agent', 'ignore', 'reject', 'voicemail', 'script'];

/**
 * The rows of the table "Incoming calls" that make sense, without the rows switched off (rows saved before the column existed are on).
 */
export function rulesOf(rows: unknown): IncomingRule[] {
    if (!Array.isArray(rows)) {
        return [];
    }
    const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
    return (rows as Array<Record<string, unknown>>)
        .filter(r => r && r.active !== false && text(r.number) && ACTIONS.includes(String(r.action)))
        .map(r => ({
            number: text(r.number),
            action: r.action as IncomingRule['action'],
            language: text(r.language),
            greeting: text(r.greeting),
            pin: r.pin !== false,
            script: text(r.script),
        }));
}

/**
 * The rows of the table "Contacts" with a name and a number, without the rows switched off.
 */
export function contactsOf(rows: unknown): Contact[] {
    if (!Array.isArray(rows)) {
        return [];
    }
    return (rows as Array<Record<string, unknown>>)
        .filter(r => r && r.active !== false && typeof r.name === 'string' && r.name.trim() && cleanNumber(r.number))
        .map(r => ({
            name: String(r.name).trim(),
            number: cleanNumber(r.number),
            language: typeof r.language === 'string' ? r.language.trim().toLowerCase() : '',
            confirm: r.confirm !== false,
        }));
}
