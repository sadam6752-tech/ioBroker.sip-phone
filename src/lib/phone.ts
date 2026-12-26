/*
 * The phone: the SIP registration, one call at a time, and what a call is for — say a message (call), say a message
 * and wait for a digit or a spoken answer (ask, with escalation over several numbers), and take an incoming call by
 * the rules of the settings: talk with the AI agent, or leave it to the other phones. It knows nothing about ioBroker
 * states; main.ts mirrors its events into them.
 */

import { EventEmitter } from 'node:events';
// only for the bounded wait while the adapter stops, when its own timers are no longer available
import { setTimeout as sleep } from 'node:timers/promises';
import { SipUA, type Reply, type StatusEvent } from './sip/ua';
import { Call, type CallResult, type DtmfMode } from './call';
import { checkNumber, cleanNumber, isEmergency, patternToRegExp, RateLimit } from './policy';
import { introFor, isNo, isYes, listen, phrasesFor, words, type Transcriber } from './speech';
import { concat, silence, tone } from './audio/pcm';
import * as sip from './sip/message';
import type { CodecName } from './sip/sdp';
import type { Failure, Logger, Timers } from './types';

export interface PhoneConfig {
    registrar: string;
    registrarPort: number;
    /** udp, or tls: SIP over an encrypted connection */
    transport: 'udp' | 'tls';
    /** on: the audio is encrypted (SRTP) and calls without it are refused */
    srtp: 'off' | 'on';
    /** SIP domain of an online provider, '' = the registrar (FRITZ!Box) */
    domain: string;
    username: string;
    /** Name for the authentication, '' = the user name */
    authUsername: string;
    password: string;
    displayName: string;
    /** Own address, '' = automatic */
    localAddress: string;
    sipPort: number;
    rtpPortMin: number;
    rtpPortMax: number;
    /** Registration time in seconds */
    expires: number;
    nat: 'auto' | 'off';
    codecs: CodecName[];
    dtmfMode: DtmfMode;
    /** Allowed numbers, one pattern per line */
    allowList: string;
    ringSec: number;
    /** Longest call in seconds, 0 = no limit */
    maxCallSec: number;
    /** Longest conversation of an incoming call in seconds, 0 = no limit */
    maxTalkSec?: number;
    /** 0 = no limit */
    callsPerHour: number;
    /** Pause after the answer, before the first words: the handset comes to the ear (ms, default 600) */
    startDelayMs?: number;
    /** Pause between the key press and the confirmation of ask (ms, default 0) */
    confirmDelayMs?: number;
    /** What to do with incoming calls, first matching rule wins */
    incomingRules: IncomingRule[];
    /** For a number without a rule: ignore (480, the other phones keep ringing), reject (603) or the answering machine */
    incomingDefault: 'ignore' | 'reject' | 'voicemail';
    /** Answering machine: seconds of ringing before it answers (another phone may take the call meanwhile) */
    voicemailRingSec?: number;
    /** People that may be called by name; their numbers are allowed like the allow list */
    contacts?: Contact[];
    /** Language of the system, for the phrases of the phone */
    language?: string;
}

/** One row of the table "Contacts" */
export interface Contact {
    name: string;
    number: string;
    /** Language of the calls to this person; '' = the language of the system */
    language?: string;
    /** call with agent: true first asks "1 to talk, 2 to decline" (default true) */
    confirm?: boolean;
}

/** Longest pause of startDelayMs and confirmDelayMs */
const MAX_DELAY_MS = 10_000;

/** One row of the table "Incoming calls" */
export interface IncomingRule {
    /** Pattern of the caller number (* any digits, ? one digit); "*" alone = every caller, also without number */
    number: string;
    action: 'agent' | 'ignore' | 'reject' | 'voicemail';
    /** Language of the conversation (de, en, ru …); '' = the language of the system */
    language?: string;
    /** Own greeting; '' = the built-in one */
    greeting?: string;
    /** Ask for the PIN of the settings before the agent (default true) */
    pin?: boolean;
}

/**
 * The first rule for a caller number; null when none matches.
 */
export function matchRule(number: string, rules: IncomingRule[]): IncomingRule | null {
    for (const rule of rules) {
        const pattern = String(rule.number || '').trim();
        if (pattern === '*') {
            return rule;
        }
        if (number && patternToRegExp(pattern)?.test(number)) {
            return rule;
        }
    }
    return null;
}

/**
 * The accepted digit a spoken answer stands for: the label of a digit in the words ("1": "yes" and the caller
 * says "yes, please"), or yes/no for labels that mean yes or no. Without answers a yes confirms: "yes".
 *
 * @returns '' when the text matches nothing
 */
export function matchSpoken(text: string, answers: Record<string, string> | null): string {
    const said = words(text);
    if (!said.length) {
        return '';
    }
    if (!answers) {
        return isYes(text) ? 'yes' : '';
    }
    for (const [digit, label] of Object.entries(answers)) {
        const want = words(label);
        if (want.length && want.every(w => said.includes(w))) {
            return digit;
        }
    }
    for (const [digit, label] of Object.entries(answers)) {
        if ((isYes(label) && isYes(text)) || (isNo(label) && isNo(text))) {
            return digit;
        }
    }
    return '';
}

/** What is said: a text for the TTS or an audio file */
export interface AudioRequest {
    text?: string;
    file?: string;
    voice?: string;
    /** Language of the text: picks the voice of the table "Voices per language" */
    language?: string;
}

export interface AudioSource {
    load(o: AudioRequest): Promise<Int16Array>;
}

export interface CallRequest extends AudioRequest {
    to: string;
    repeat?: number;
    ringSec?: number;
    /** Pause after the answer in ms, once per call; default: the setting */
    startDelayMs?: number;
    /** After the answer (and the text) the person talks to the agent */
    agent?: boolean;
    /** With agent: first "1 to talk, 2 to decline"; default: the setting of the contact, else true */
    confirm?: boolean;
    /** With agent: ask for the agent PIN first (default true) */
    agentPin?: boolean;
    /** With agent: own greeting; '' = the built-in one */
    agentGreeting?: string;
    timeoutSec?: number;
}

export interface AskRequest extends AudioRequest {
    to: string | string[];
    answers?: Record<string, string> | string[];
    repeat?: number;
    timeoutSec?: number;
    ringSec?: number;
    /** Pause after the answer in ms, once per call; default: the setting */
    startDelayMs?: number;
    confirmText?: string;
    /** Pause between the key press and the confirmation in ms; default: the setting */
    confirmDelayMs?: number;
    /** Also accept a spoken answer (needs the speech recognition of the settings) */
    speech?: boolean;
    /** Language of the spoken answer */
    language?: string;
    /** This digit hands the call over to a conversation with the agent instead of hanging up */
    agent?: string;
    /** Ask for the agent PIN before the conversation (default true) */
    agentPin?: boolean;
    /** Own greeting of the agent; '' = the built-in one */
    agentGreeting?: string;
    /** What the agent is told about the call (default: the text) */
    context?: TalkContext;
}

export interface CallAnswer {
    ok: true;
    call: string;
    number: string;
    result: CallResult | '';
    seconds: number;
    /** The call goes on as a conversation with the agent */
    agent?: true;
}

export interface Attempt {
    number: string;
    result: CallResult | '';
    seconds?: number;
    error?: string;
}

export interface AskAnswer {
    answer: string;
    label?: string;
    /** The spoken answer as recognized */
    text?: string;
    number: string;
    call: string;
    attempts: Attempt[];
    /** The call goes on as a conversation with the agent; call.result follows when it ends */
    agent?: true;
}

/** Why the agent talks in an outgoing call: the message the person was called with ('' = none) */
export interface TalkContext {
    message: string;
    /** Name of the contact that was called */
    name?: string;
}

export interface HistoryEntry {
    id: string;
    time: number;
    direction: string;
    number: string;
    name: string;
    result: CallResult | '';
    seconds: number;
    answer?: string;
    label?: string;
}

export interface CallInfo {
    id: string;
    direction: string;
    number: string;
    name: string;
    state: string;
    result?: CallResult | '';
    seconds: number;
    time?: number;
}

export interface PhoneStatus {
    registered: boolean;
    status: string;
    error?: string;
    user: string;
    registrar: string;
    contact: string;
    nat: boolean;
    codecs: CodecName[];
    since?: number;
    expires?: number;
}

type Ok = { ok: true };

/** The phone: registration and one call at a time. */
export class Phone extends EventEmitter {
    private readonly config: PhoneConfig;
    private readonly timers: Timers;
    private readonly log: Logger;
    private readonly audio: AudioSource;
    private readonly limit: RateLimit;
    private readonly talk: ((call: Call, rule: IncomingRule, context?: TalkContext) => Promise<void>) | null;
    private readonly voicemail: ((call: Call, rule: IncomingRule) => Promise<void>) | null;
    private readonly maxTimers = new WeakMap<Call, unknown>();
    private readonly stt: Transcriber | null;
    current: Call | null = null;
    /** The current call while it only rings for the answering machine: an own call may take the line */
    private waiting: Call | null = null;
    history: HistoryEntry[] = [];
    readonly ua: SipUA;

    constructor(opts: {
        config: PhoneConfig;
        timers: Timers;
        log: Logger;
        audio: AudioSource;
        version?: string;
        /** Conversation in an incoming call (rule action "agent") or after the agent digit of ask */
        talk?: (call: Call, rule: IncomingRule, context?: TalkContext) => Promise<void>;
        /** Answering machine (rule action "voicemail"): greeting and message of the answered call */
        voicemail?: (call: Call, rule: IncomingRule) => Promise<void>;
        /** Speech recognition for spoken answers of ask */
        stt?: Transcriber;
    }) {
        super();
        this.talk = opts.talk || null;
        this.voicemail = opts.voicemail || null;
        this.stt = opts.stt || null;
        this.config = opts.config;
        this.timers = opts.timers;
        this.log = opts.log;
        this.audio = opts.audio;
        this.limit = new RateLimit(opts.config.callsPerHour);
        this.ua = new SipUA({
            registrar: opts.config.registrar,
            registrarPort: opts.config.registrarPort,
            transport: opts.config.transport,
            domain: opts.config.domain,
            authUsername: opts.config.authUsername,
            username: opts.config.username,
            password: opts.config.password,
            displayName: opts.config.displayName,
            localPort: opts.config.sipPort,
            localAddress: opts.config.localAddress,
            nat: opts.config.nat,
            expires: opts.config.expires,
            userAgent: `ioBroker.sip-phone${opts.version ? `/${opts.version}` : ''}`,
            timers: opts.timers,
            log: opts.log,
        });
        this.ua.on('status', (s: StatusEvent) => this.emit('status', s));
        this.ua.on('request', (req: sip.SipMessage, reply: Reply) => this.onRequest(req, reply));
        this.ua.on('ack', (req: sip.SipMessage) => {
            if (this.current && sip.first(req, 'call-id') === this.current.callId) {
                this.current.onAck();
            }
        });
    }

    /** Opens the SIP socket and registers. */
    async start(): Promise<void> {
        await this.ua.start();
    }

    /** Ends a running call and removes the registration. */
    async stop(): Promise<void> {
        this.ua.closing = true;
        if (this.current) {
            await Promise.race([this.current.hangup('cancelled').catch(() => undefined), sleep(1000)]);
        }
        await this.ua.stop();
    }

    /**
     * Routes a request of the registrar: to the call it belongs to, otherwise a new incoming call.
     *
     * @returns true when answered
     */
    private onRequest(req: sip.SipMessage, reply: Reply): boolean {
        const callId = req.headers['call-id']?.[0];
        if (this.current && callId === this.current.callId) {
            this.current.onRequest(req, reply);
            return true;
        }
        if (req.method === 'INVITE') {
            this.incoming(req, reply);
            return true;
        }
        if (req.method === 'NOTIFY') {
            reply(200, 'OK'); // message waiting and similar: nothing to do
            return true;
        }
        return false;
    }

    /**
     * A new incoming call: busy during a call, otherwise the rule of the caller number decides.
     */
    private incoming(req: sip.SipMessage, reply: Reply): void {
        const from = sip.first(req, 'from');
        const number = cleanNumber(sip.userOf(sip.uriOf(from)));
        const name = sip.displayName(from);
        const who = `${name ? `"${name}" ` : ''}${number || 'without number'}`;
        if (this.current || this.ua.closing) {
            this.log.info(`Incoming call from ${who}: busy`);
            reply(486, 'Busy Here');
            this.record({ direction: 'in', number, name, result: 'busy' });
            return;
        }
        const rule = matchRule(number, this.config.incomingRules || []);
        let action = rule?.action || this.config.incomingDefault || 'ignore';
        if ((action === 'agent' && !this.talk) || (action === 'voicemail' && !this.voicemail)) {
            action = 'ignore';
        }
        if (action === 'voicemail') {
            this.answerLater(req, reply, number, who, rule || { number: '*', action: 'voicemail' });
            return;
        }
        if (action !== 'agent') {
            this.log.info(
                `Incoming call from ${who}: ${action === 'reject' ? 'rejected' : 'left to the other phones'} ` +
                    `(${rule ? `rule ${rule.number}` : 'no rule for this number'})`,
            );
            if (action === 'reject') {
                reply(603, 'Decline');
            } else {
                reply(480, 'Temporarily Unavailable');
            }
            this.record({ direction: 'in', number, name, result: 'rejected' });
            return;
        }
        const call = Call.incoming(this.callOptions(number), req, reply);
        this.track(call);
        this.log.info(`Incoming call from ${who}: taken for the agent (rule ${rule?.number})`);
        void (async () => {
            await this.delay(500); // one ring, so the caller hears that the call went through
            if (await call.answer()) {
                await this.talk?.(call, rule as IncomingRule);
            }
            if (call.state === 'connected') {
                await call.hangup();
            }
            await call.ended;
            this.done(call);
        })().catch((e: Error) => this.log.warn(`Incoming call from ${who}: ${e.message}`));
    }

    /**
     * The answering machine: lets the call ring (the other phones may take it, then the FRITZ!Box cancels it here),
     * answers after the ring time and hands it over.
     */
    private answerLater(req: sip.SipMessage, reply: Reply, number: string, who: string, rule: IncomingRule): void {
        const call = Call.incoming(this.callOptions(number), req, reply);
        this.track(call);
        this.waiting = call;
        const ringSec = clamp(this.config.voicemailRingSec, 0, 120, 20);
        this.log.info(`Incoming call from ${who}: answering machine after ${ringSec} s (rule ${rule.number})`);
        void (async () => {
            await this.ringing(call, Math.max(500, ringSec * 1000));
            if (this.waiting === call) {
                this.waiting = null; // from here on the line is taken
            }
            const answered = call.state === 'ringing' && (await call.answer());
            if (answered) {
                try {
                    await this.voicemail?.(call, rule);
                } catch (e) {
                    // hanging up during the greeting is normal; anything else must not keep the line
                    const text = `Answering machine, call from ${who}: ${(e as Error).message}`;
                    if (call.state === 'connected') {
                        this.log.warn(text);
                    } else {
                        this.log.debug(text);
                    }
                }
            }
            if (call.state === 'connected') {
                await call.hangup();
            }
            await call.ended;
            this.done(call, { label: 'voicemail' });
        })().catch((e: Error) => this.log.warn(`Incoming call from ${who}: ${e.message}`));
    }

    /** Waits while a call rings; over at once when it ends (the caller hung up or another phone answered). */
    private ringing(call: Call, ms: number): Promise<void> {
        if (call.state !== 'ringing') {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            const timer: { id?: unknown } = {};
            const finish = (): void => {
                this.timers.clearTimeout(timer.id);
                call.removeListener('end', finish);
                resolve();
            };
            timer.id = this.timers.setTimeout(finish, ms);
            call.once('end', finish);
        });
    }

    get registered(): boolean {
        return this.ua.registered;
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => this.timers.setTimeout(resolve, ms));
    }

    /**
     * A pause within a call; it is over at once when the call ends, so the phone is free again.
     *
     * @param call - The connected call
     * @param ms - Length
     */
    private pause(call: Call, ms: number): Promise<void> {
        if (ms <= 0 || call.state !== 'connected') {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            const timer: { id?: unknown } = {};
            const finish = (): void => {
                this.timers.clearTimeout(timer.id);
                call.removeListener('end', finish);
                resolve();
            };
            timer.id = this.timers.setTimeout(finish, ms);
            call.once('end', finish);
        });
    }

    /** The pause before the first words: they are lost while the handset comes to the ear */
    private startDelay(ms: unknown): number {
        return clamp(ms, 0, MAX_DELAY_MS, clamp(this.config.startDelayMs, 0, MAX_DELAY_MS, 600));
    }

    /**
     * Checks everything before a clean number is dialled; null = may be dialled.
     */
    private refuse(number: string): Failure | null {
        if (!this.registered) {
            return { error: `The phone is not registered (${this.ua.status})`, reason: 'NOT_CONNECTED' };
        }
        if (this.current && this.current !== this.waiting) {
            return { error: 'A call is already running', reason: 'BUSY' };
        }
        const verdict = checkNumber(number, this.config.allowList);
        if (!verdict.ok && !(verdict.reason === 'NOT_ALLOWED' && this.contactOf(number) && !isEmergency(number))) {
            return { error: verdict.error, reason: verdict.reason };
        }
        return null;
    }

    /** The contact with this number */
    contactOf(number: string): Contact | undefined {
        return number ? (this.config.contacts || []).find(c => cleanNumber(c.number) === number) : undefined;
    }

    /**
     * A number or a name of the contacts to the number to dial: the exact name first, then a part of it.
     */
    resolve(to: unknown): { number: string; contact?: Contact } | Failure {
        const raw = typeof to === 'string' || typeof to === 'number' ? String(to).trim() : '';
        const contacts = (this.config.contacts || []).filter(c => c.name && cleanNumber(c.number));
        const names = contacts.map(c => c.name);
        if (!raw) {
            return { error: 'to is missing', reason: 'BAD_REQUEST' };
        }
        if (!/\p{L}/u.test(raw)) {
            const number = cleanNumber(raw);
            return { number, contact: this.contactOf(number) };
        }
        const name = raw.toLowerCase();
        let found = contacts.filter(c => c.name.trim().toLowerCase() === name);
        if (!found.length) {
            found = contacts.filter(c => c.name.toLowerCase().includes(name));
        }
        if (found.length === 1) {
            return { number: cleanNumber(found[0].number), contact: found[0] };
        }
        return found.length
            ? { error: `"${raw}" fits several contacts`, reason: 'AMBIGUOUS', candidates: found.map(c => c.name) }
            : { error: `No contact "${raw}" in the adapter settings`, reason: 'NOT_FOUND', candidates: names };
    }

    /** The contacts that may be called by name (without their numbers) */
    getContacts(): { contacts: Array<{ name: string; language?: string }> } {
        return {
            contacts: (this.config.contacts || [])
                .filter(c => c.name && cleanNumber(c.number))
                .map(c => ({ name: c.name, ...(c.language ? { language: c.language } : {}) })),
        };
    }

    private hourlyLimit(): Failure {
        return { error: `More than ${this.config.callsPerHour} calls in one hour`, reason: 'NOT_ALLOWED' };
    }

    /**
     * Calls a number and says something (or nothing: then it only rings and ends when answered).
     */
    async call(m: CallRequest): Promise<CallAnswer | AskAnswer | Failure> {
        const to = this.resolve(m.to);
        if ('error' in to) {
            return to;
        }
        const number = to.number;
        const no = this.refuse(number);
        if (no) {
            return no;
        }
        const language = m.language || to.contact?.language || undefined;
        if (m.agent) {
            return this.callAgent({ ...m, language }, number, to.contact);
        }
        m = { ...m, language };
        let audio: Int16Array | null = null;
        if (m.text || m.file) {
            try {
                audio = await this.audio.load(m);
            } catch (e) {
                return { error: (e as Error).message, reason: 'BAD_REQUEST' };
            }
        }
        // checked again: another call may have started while the speech was made
        const busy = this.refuse(number);
        if (busy) {
            return busy;
        }
        if (!this.limit.take()) {
            return this.hourlyLimit();
        }
        const repeat = clamp(m.repeat, 1, 10, 1);
        const call = await this.dial(number, m.ringSec);
        if (call.state === 'connected') {
            try {
                await this.pause(call, this.startDelay(m.startDelayMs));
                if (audio) {
                    for (let i = 0; i < repeat && call.state === 'connected'; i++) {
                        await call.rtp?.play(concat(audio, silence(i < repeat - 1 ? 1000 : 400)));
                    }
                } else {
                    await this.delay(2000);
                }
            } catch {
                // the other side hung up while it was spoken
            }
            await call.hangup();
        }
        await call.ended;
        return this.done(call);
    }

    /**
     * A call to talk with the agent: with confirm first "1 to talk, 2 to decline" (an ask), else the conversation
     * starts right after the answer and the text.
     */
    private async callAgent(
        m: CallRequest,
        number: string,
        contact?: Contact,
    ): Promise<CallAnswer | AskAnswer | Failure> {
        if (!this.talk) {
            return { error: 'No agent is set in the settings', reason: 'NOT_SUPPORTED' };
        }
        if (m.file) {
            return { error: 'agent works with text only, not with file', reason: 'BAD_REQUEST' };
        }
        const language = m.language || this.config.language || 'en';
        const phrases = phrasesFor(language);
        const message = String(m.text || '').trim();
        const confirm = m.confirm ?? contact?.confirm ?? true;
        if (confirm) {
            const res = await this.ask({
                to: number,
                text: `${message || introFor(language, contact?.name)} ${phrases.agentOffer}`,
                answers: { 1: 'agent', 2: 'declined' },
                agent: '1',
                agentPin: m.agentPin,
                agentGreeting: m.agentGreeting,
                confirmText: phrases.goodbye,
                voice: m.voice,
                language: m.language,
                ringSec: m.ringSec,
                repeat: m.repeat,
                timeoutSec: m.timeoutSec,
                startDelayMs: m.startDelayMs,
                context: { message, name: contact?.name },
            });
            return res;
        }
        let audio: Int16Array;
        try {
            // without an own text the person is greeted, so the PIN prompt that follows has a start
            audio = await this.audio.load({
                text: message || introFor(language, contact?.name),
                voice: m.voice,
                language: m.language,
            });
        } catch (e) {
            return { error: (e as Error).message, reason: 'BAD_REQUEST' };
        }
        // checked again: another call may have started while the speech was made
        const busy = this.refuse(number);
        if (busy) {
            return busy;
        }
        if (!this.limit.take()) {
            return this.hourlyLimit();
        }
        const call = await this.dial(number, m.ringSec);
        if (call.state !== 'connected') {
            await call.ended;
            return this.done(call);
        }
        try {
            await this.pause(call, this.startDelay(m.startDelayMs));
            await call.rtp?.play(concat(audio, silence(400)));
        } catch {
            // hung up while it was spoken
        }
        if (call.state !== 'connected') {
            await call.ended;
            return this.done(call);
        }
        this.handOver(call, {
            language: m.language,
            greeting: m.agentGreeting,
            pin: m.agentPin !== false,
            context: { message, name: contact?.name },
            answer: '',
            label: 'agent',
        });
        return { ok: true, call: call.id, number, result: 'answered', seconds: call.seconds, agent: true };
    }

    /**
     * Calls numbers one after another, says the text and waits for a digit.
     */
    async ask(m: AskRequest): Promise<AskAnswer | Failure> {
        const numbers: string[] = [];
        let language = m.language;
        for (const to of (Array.isArray(m.to) ? m.to : [m.to]).filter(t => t !== '' && t !== null && t !== undefined)) {
            const r = this.resolve(to);
            if ('error' in r) {
                return r;
            }
            numbers.push(r.number);
            language ||= r.contact?.language || undefined;
        }
        if (!numbers.length) {
            return { error: 'to is missing', reason: 'BAD_REQUEST' };
        }
        m = { ...m, language };
        if (!m.text && !m.file) {
            return { error: 'text or file is missing', reason: 'BAD_REQUEST' };
        }
        for (const n of numbers) {
            const no = this.refuse(n);
            if (no && no.reason !== 'NOT_CONNECTED' && no.reason !== 'BUSY') {
                return no; // check the whole list before the first call
            }
        }
        let answers = normalizeAnswers(m.answers);
        const agentDigit =
            m.agent === undefined || m.agent === null || m.agent === '' ? '' : String(m.agent).toUpperCase();
        if (agentDigit) {
            if (!/^[0-9*#A-D]$/.test(agentDigit)) {
                return { error: 'agent must be one key of the keypad (0-9, * or #)', reason: 'BAD_REQUEST' };
            }
            if (!this.talk) {
                return { error: 'No agent is set in the settings', reason: 'NOT_SUPPORTED' };
            }
            if (answers && answers[agentDigit] === undefined) {
                answers = { ...answers, [agentDigit]: 'agent' };
            }
        }
        let audio: Int16Array;
        let confirm = concat(tone(880, 150), silence(80), tone(1320, 200));
        try {
            audio = await this.audio.load(m);
            if (m.confirmText) {
                confirm = await this.audio.load({ text: m.confirmText, voice: m.voice, language: m.language });
            }
        } catch (e) {
            return { error: (e as Error).message, reason: 'BAD_REQUEST' };
        }
        const repeat = clamp(m.repeat, 1, 10, 3);
        const timeoutSec = clamp(m.timeoutSec, 10, 600, 45);
        const confirmDelay = clamp(
            m.confirmDelayMs,
            0,
            MAX_DELAY_MS,
            clamp(this.config.confirmDelayMs, 0, MAX_DELAY_MS, 0),
        );
        const attempts: Attempt[] = [];
        for (const number of numbers) {
            const no = this.refuse(number);
            if (no) {
                attempts.push({ number, result: 'failed', error: no.error });
                if (no.reason === 'NOT_CONNECTED') {
                    return { ...no, attempts };
                }
                continue;
            }
            if (!this.limit.take()) {
                return { ...this.hourlyLimit(), attempts };
            }
            const call = await this.dial(number, m.ringSec);
            let answer = '';
            let text: string | undefined;
            if (call.state === 'connected') {
                const got = await this.waitForAnswer(call, audio, answers, repeat, timeoutSec, m);
                answer = got.answer;
                text = got.text;
                if (agentDigit && answer === agentDigit && call.state === 'connected' && this.talk) {
                    attempts.push({ number, result: 'answered' });
                    this.handOver(call, {
                        language: m.language,
                        greeting: m.agentGreeting,
                        pin: m.agentPin !== false,
                        context: m.context || { message: m.text ? String(m.text) : 'an audio message' },
                        answer,
                        label: answers?.[answer] ?? 'agent',
                    });
                    return {
                        answer,
                        label: answers?.[answer] ?? 'agent',
                        ...(text ? { text } : {}),
                        number,
                        call: call.id,
                        attempts,
                        agent: true,
                    };
                }
                if (answer && call.state === 'connected') {
                    call.confirm();
                    if (got.key) {
                        // the phone was taken from the ear to press the key
                        await this.pause(call, confirmDelay);
                    }
                    try {
                        await call.rtp?.play(concat(confirm, silence(300)));
                    } catch {
                        // hung up right after the digit
                    }
                }
                await call.hangup();
            }
            await call.ended;
            const label = answers?.[answer] ?? (answer === 'yes' ? 'yes' : undefined);
            const done = this.done(call, answer ? { answer, label } : {});
            attempts.push({ number, result: done.result, seconds: done.seconds });
            if (answer) {
                return { answer, label, ...(text ? { text } : {}), number, call: call.id, attempts };
            }
        }
        return { error: 'Nobody confirmed', reason: 'NO_ANSWER', attempts };
    }

    /**
     * Plays the message and waits for a digit, or — with speech — also for a spoken answer in the pauses.
     */
    /**
     * Goes on with a call of ask as a conversation with the agent, in the background: the caller of ask has its
     * answer already, the result of the call follows in the history and in call.result.
     */
    private handOver(
        call: Call,
        o: { language?: string; greeting?: string; pin: boolean; context: TalkContext; answer: string; label: string },
    ): void {
        const number = call.number;
        this.log.info(`Call to ${number}: handed over to the agent`);
        this.setLimit(call, this.config.maxTalkSec ?? 900); // a conversation now, no longer a message
        const rule: IncomingRule = { number, action: 'agent', language: o.language, greeting: o.greeting, pin: o.pin };
        void (async () => {
            try {
                await this.talk?.(call, rule, o.context);
            } finally {
                if (call.state === 'connected') {
                    await call.hangup();
                }
                await call.ended;
                this.done(call, { ...(o.answer ? { answer: o.answer } : {}), label: o.label });
            }
        })().catch((e: Error) => this.log.warn(`Call to ${number}: ${e.message}`));
    }

    private async waitForAnswer(
        call: Call,
        audio: Int16Array,
        answers: Record<string, string> | null,
        repeat: number,
        timeoutSec: number,
        m: AskRequest,
    ): Promise<{ answer: string; text?: string; key?: boolean }> {
        const stt = this.stt;
        if (!m.speech || !stt) {
            const startDelay = this.startDelay(m.startDelayMs);
            return { answer: await this.waitForDigit(call, audio, answers, repeat, timeoutSec, startDelay), key: true };
        }
        // half duplex: speak, then listen in the pause; a digit counts at any time
        const early = await this.pauseForDigit(call, this.startDelay(m.startDelayMs), answers);
        if (early) {
            return { answer: early, key: true };
        }
        const end = Date.now() + timeoutSec * 1000; // the pause does not shorten the time to answer
        for (let i = 0; call.state === 'connected' && Date.now() < end; i++) {
            if (i < repeat) {
                let digit = '';
                const onDigit = (d: string): void => {
                    if (!answers || answers[d] !== undefined) {
                        digit = d;
                        call.rtp?.stopPlaying();
                    }
                };
                call.on('dtmf', onDigit);
                try {
                    await call.rtp?.play(concat(audio, silence(300)));
                } catch {
                    return { answer: '' };
                } finally {
                    call.removeListener('dtmf', onDigit);
                }
                if (digit) {
                    return { answer: digit, key: true };
                }
            }
            const heard = await listen(call, {
                timers: this.timers,
                waitMs: i < repeat - 1 ? 3000 : end - Date.now(),
                ignoreMs: 150,
            });
            if (heard.kind === 'ended') {
                return { answer: '' };
            }
            if (heard.kind === 'digit') {
                if (!answers || answers[heard.digit] !== undefined) {
                    return { answer: heard.digit, key: true };
                }
                continue;
            }
            if (heard.kind === 'phrase') {
                try {
                    const text = await stt.transcribe(heard.pcm, m.language);
                    const answer = matchSpoken(text, answers);
                    this.log.debug(`ask: heard "${text}"${answer ? ` = ${answer}` : ''}`);
                    if (answer) {
                        return { answer, text };
                    }
                } catch (e) {
                    this.log.warn(`ask: ${(e as Error).message}`);
                }
            }
        }
        return { answer: '' };
    }

    /**
     * The pause before the message; an accepted digit ends it.
     *
     * @returns The digit, '' without one
     */
    private async pauseForDigit(call: Call, ms: number, answers: Record<string, string> | null): Promise<string> {
        let digit = '';
        const pressed: { resolve?: () => void } = {};
        const key = new Promise<void>(resolve => (pressed.resolve = resolve));
        const onDigit = (d: string): void => {
            if (!digit && (!answers || answers[d] !== undefined)) {
                digit = d;
                pressed.resolve?.();
            }
        };
        call.on('dtmf', onDigit);
        try {
            await Promise.race([this.pause(call, ms), key]);
        } finally {
            call.removeListener('dtmf', onDigit);
        }
        return digit;
    }

    /**
     * Plays the message until an accepted digit comes or the time is over.
     *
     * answers: the accepted digits; null = any digit.
     *
     * @returns The digit, '' without one
     */
    private waitForDigit(
        call: Call,
        audio: Int16Array,
        answers: Record<string, string> | null,
        repeat: number,
        timeoutSec: number,
        startDelay: number,
    ): Promise<string> {
        return new Promise(resolve => {
            let over = false;
            let timer: unknown = null;
            const listeners: { digit?: (d: string) => void; end?: () => void } = {};
            const finish = (digit: string): void => {
                if (over) {
                    return;
                }
                over = true;
                this.timers.clearTimeout(timer);
                if (listeners.digit) {
                    call.removeListener('dtmf', listeners.digit);
                }
                if (listeners.end) {
                    call.removeListener('end', listeners.end);
                }
                call.rtp?.stopPlaying();
                resolve(digit);
            };
            listeners.digit = d => {
                if (!answers || answers[d] !== undefined) {
                    finish(d);
                }
            };
            listeners.end = () => finish('');
            call.on('dtmf', listeners.digit);
            call.once('end', listeners.end);
            (async () => {
                await this.pause(call, startDelay);
                if (over) {
                    return;
                }
                // from here on: the pause does not shorten the time to answer
                timer = this.timers.setTimeout(() => finish(''), timeoutSec * 1000);
                for (let i = 0; i < repeat && !over && call.state === 'connected'; i++) {
                    await call.rtp?.play(concat(audio, silence(2500)));
                }
            })().catch(() => undefined);
        });
    }

    /**
     * Dials one clean number and keeps the call as the current one until it ends.
     */
    private async dial(number: string, ringSec?: number): Promise<Call> {
        // an alarm must not wait until the answering machine is done: leave the ringing call to the other phones
        this.waiting?.reject(480, 'Temporarily Unavailable', 'missed', 'the line was needed for an own call');
        const call = new Call(this.callOptions(number));
        this.track(call);
        this.log.info(`Calling ${number}`);
        await call.dial(clamp(ringSec, 5, 300, this.config.ringSec));
        return call;
    }

    private callOptions(number: string): ConstructorParameters<typeof Call>[0] {
        return {
            ua: this.ua,
            number,
            codecs: this.config.codecs,
            dtmfMode: this.config.dtmfMode,
            rtpPortMin: this.config.rtpPortMin,
            rtpPortMax: this.config.rtpPortMax,
            srtp: this.config.srtp,
            timers: this.timers,
            log: this.log,
        };
    }

    /**
     * Keeps the call as the current one until it ends, with the longest call time and the events for main.
     */
    private track(call: Call): void {
        this.current = call;
        // outgoing calls say a message, incoming ones are conversations: each has its own limit
        const maxSec = call.direction === 'in' ? (this.config.maxTalkSec ?? 900) : this.config.maxCallSec;
        call.on('state', (state: string) => {
            if (state === 'connected') {
                this.setLimit(call, maxSec);
            }
            if (state === 'ended') {
                this.clearLimit(call);
                if (this.current === call) {
                    this.current = null;
                }
                if (this.waiting === call) {
                    this.waiting = null;
                }
            }
            this.emit('call', call);
        });
        call.on('dtmf', () => this.emit('call', call));
        this.emit('call', call);
    }

    /**
     * Records the ended call and builds the answer of call.
     */
    private done(call: Call, extra: { answer?: string; label?: string } = {}): CallAnswer {
        this.record({
            id: call.id,
            time: call.startedAt,
            direction: call.direction,
            number: call.number,
            name: call.name,
            result: call.result,
            seconds: call.seconds,
            ...extra,
        });
        this.log.info(
            `Call ${call.direction === 'in' ? 'from' : 'to'} ${call.number || 'unknown'}: ${call.result}` +
                `${call.reason ? ` (${call.reason})` : ''}, ${call.seconds} s`,
        );
        return { ok: true, call: call.id, number: call.number, result: call.result, seconds: call.seconds };
    }

    /** (Re)starts the longest call time of a connected call; 0 = no limit. */
    private setLimit(call: Call, maxSec: number): void {
        this.clearLimit(call);
        if (maxSec > 0) {
            this.maxTimers.set(
                call,
                this.timers.setTimeout(() => {
                    this.log.info(`Call with ${call.number || 'unknown'} reached the longest call time, hanging up`);
                    call.hangup().catch((e: Error) => this.log.debug(`Hangup: ${e.message}`));
                }, maxSec * 1000),
            );
        }
    }

    private clearLimit(call: Call): void {
        const timer = this.maxTimers.get(call);
        if (timer) {
            this.timers.clearTimeout(timer);
            this.maxTimers.delete(call);
        }
    }

    /** Adds a call to the history (newest first, 20 entries). */
    private record(e: Partial<HistoryEntry> & Pick<HistoryEntry, 'direction' | 'number' | 'result'>): void {
        this.history.unshift({ id: sip.randomId(6), time: Date.now(), name: '', seconds: 0, ...e });
        this.history.length = Math.min(this.history.length, 20);
        this.emit('history', this.history);
    }

    /**
     * Hangs up the current call (only the given one, when an id is given).
     */
    async hangup(m: { call?: string } = {}): Promise<Ok | Failure> {
        const call = this.current;
        if (!call || (m.call && m.call !== call.id)) {
            return { error: 'No such call', reason: 'NOT_FOUND' };
        }
        await call.hangup(call.state === 'connected' ? undefined : 'cancelled');
        return { ok: true };
    }

    /**
     * Says something into the current call; answers when it has been said.
     */
    async say(m: AudioRequest & { call?: string }): Promise<Ok | Failure> {
        const call = this.current;
        if (!call || call.state !== 'connected' || (m.call && m.call !== call.id)) {
            return { error: 'No call is connected', reason: 'NOT_FOUND' };
        }
        let audio: Int16Array;
        try {
            audio = await this.audio.load(m);
        } catch (e) {
            return { error: (e as Error).message, reason: 'BAD_REQUEST' };
        }
        try {
            await call.rtp?.play(concat(audio, silence(300)));
        } catch {
            return { error: 'The call ended while it was spoken', reason: 'NOT_CONNECTED' };
        }
        return { ok: true };
    }

    /**
     * Sends digits into the current call (opens a door at an intercom).
     */
    async sendDtmf(m: { digits: string; call?: string }): Promise<Ok | Failure> {
        const call = this.current;
        if (!call || call.state !== 'connected' || (m.call && m.call !== call.id)) {
            return { error: 'No call is connected', reason: 'NOT_FOUND' };
        }
        const digits = String(m.digits ?? '').toUpperCase();
        if (!/^[0-9*#A-D]{1,32}$/.test(digits)) {
            return { error: 'digits must be 0-9, *, #, A-D', reason: 'BAD_REQUEST' };
        }
        try {
            await call.sendDtmf(digits);
        } catch (e) {
            return { error: (e as Error).message, reason: 'FAILED' };
        }
        return { ok: true };
    }

    /** The running call and the last calls */
    getCalls(): { calls: CallInfo[] } {
        const c = this.current;
        const running: CallInfo[] = c
            ? [{ id: c.id, direction: c.direction, number: c.number, name: c.name, state: c.state, seconds: c.seconds }]
            : [];
        return {
            calls: [
                ...running,
                ...this.history.map(h => ({
                    id: h.id,
                    direction: h.direction,
                    number: h.number,
                    name: h.name,
                    state: 'ended',
                    result: h.result,
                    seconds: h.seconds,
                    time: h.time,
                })),
            ],
        };
    }

    /** The registration state */
    getStatus(): PhoneStatus {
        return {
            registered: this.ua.registered,
            status: this.ua.status,
            error: this.ua.lastError || undefined,
            user: this.config.username,
            registrar: this.config.registrar || this.config.domain,
            contact: `${this.ua.contactHost}:${this.ua.contactPort}`,
            nat: this.ua.contactHost !== this.ua.localIp,
            codecs: this.config.codecs,
            since: this.ua.registered ? this.ua.registeredSince : undefined,
            expires: this.ua.registered ? this.ua.grantedExpires : undefined,
        };
    }
}

/**
 * A bounded integer; def for a missing or wrong value.
 */
export function clamp(v: unknown, min: number, max: number, def: number): number {
    const n = Number(v);
    if (v === undefined || v === null || v === '' || !Number.isFinite(n)) {
        return def;
    }
    return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Accepted digits from {digit: label} or a list of digits; null = any digit.
 */
export function normalizeAnswers(answers: unknown): Record<string, string> | null {
    const out: Record<string, string> = {};
    if (Array.isArray(answers)) {
        for (const a of answers) {
            out[String(a)] = String(a);
        }
    } else if (answers && typeof answers === 'object') {
        for (const [k, v] of Object.entries(answers)) {
            const d = String(k).toUpperCase();
            if (/^[0-9*#A-D]$/.test(d)) {
                out[d] = String(v);
            }
        }
    }
    return Object.keys(out).length ? out : null;
}
