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
    /** Also recognize the keys of a caller as tones in the audio */
    dtmfTones?: boolean;
    /** Allowed numbers, one pattern per line */
    allowList: string;
    ringSec: number;
    /** Longest call in seconds, 0 = no limit */
    maxCallSec: number;
    /** Longest conversation of an incoming call in seconds, 0 = no limit */
    maxTalkSec?: number;
    /** 0 = no limit */
    callsPerHour: number;
    /** A call waits this long for a free line, 0 = BUSY at once */
    busyWaitSec?: number;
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

/** A priority call waits this long for the line when another priority call has it */
const PRIORITY_WAIT_SEC = 600;
/** An ask that a priority call interrupted waits at least this long to go on */
const RESUME_WAIT_SEC = 600;
/** The same number is called again at most so often after an interruption */
const MAX_RESUMES = 3;
/** Longest pause of startDelayMs and confirmDelayMs */
const MAX_DELAY_MS = 10_000;
/** A call for the scripts falls back to the default action when no script takes it in this time */
export const ROUTE_WAIT_MS = 3000;
/** A connected call of the scripts is hung up when no script command comes for this long */
const ROUTE_IDLE_MS = 60_000;
/**
 * A menu that repeats without looking at the answers never ends after the caller hung up: every command fails at once
 * and the next one follows. So many commands for a call that is over are answered at once, enough for a menu that ends;
 * the blocks of Blockly stop a little earlier (admin/blockly.js).
 */
export const ROUTE_LATE_MAX = 60;
/** All further ones are answered only after this time */
export const ROUTE_LATE_MS = 600_000;
/** Pause after each message of a script */
const ROUTE_PAUSE_MS = 800;
/** A call of the scripts rings at least this long before it is answered: the Telekom hangs up an answer within ms */
const ROUTE_MIN_RING_MS = 1000;

/** A new incoming call handed to the scripts (state call.incoming) */
export interface IncomingEvent {
    id: string;
    number: string;
    name: string;
    time: number;
    /** The script chosen in the rule (script.js.…); '' = any script with the trigger of this instance */
    script: string;
}

/** A command of a script for the call it was handed (sendTo "route") */
export interface RouteRequest extends AudioRequest {
    /** Id of the call from call.incoming; empty = the call the scripts have */
    call?: string;
    action: 'answer' | 'play' | 'digit' | 'transfer' | 'agent' | 'voicemail' | 'mailbox' | 'end';
    /** play: a key ends the message early (default true); the key is kept for "digit" */
    stopOnDigit?: boolean;
    /** digit: seconds to wait for a key (default 10) */
    timeoutSec?: number;
    /** transfer: the number to put the caller through to (must be in the allow list) */
    to?: string;
    /** transfer: seconds it may ring there (default 30) */
    ringSec?: number;
    /** agent, mailbox: ask for the PIN first (default true) */
    pin?: boolean;
    /** mailbox: key 3 calls the caller of a message back: allowed numbers and contacts (default), all (only with the PIN) or off */
    callBack?: 'allowed' | 'all' | 'off';
    /** end: hangup, reject (603), busy (486) or others (480, the other phones may take it) */
    how?: 'hangup' | 'reject' | 'busy' | 'others';
}

/** How listening to the answering machine for a script ended */
export type MailboxResult = 'back' | 'ended' | 'noPin';

/** Calling back the caller of a message, from the answering machine of a script */
export interface MailboxCallBack {
    /** May this number be called back */
    canCall(number: string): boolean;
    /** Calls the number with the ringing tone for the caller and joins both calls; the caller stays on the line after it */
    call(number: string): Promise<'answered' | 'no-answer' | 'ended'>;
}

/** The call the scripts have: digits pressed since the last question, the timers */
interface Routed {
    call: Call;
    taken: boolean;
    digits: string[];
    /** A long action is running (transfer, agent, answering machine): no idle hangup */
    busy: boolean;
    waitTimer: unknown;
    idleTimer: unknown;
    /** The default action of the settings, when no script takes the call */
    fallback: () => void;
    /** When it started ringing (ms) */
    since: number;
    /** The rule of the call; its PIN is asked before the first command that needs the line */
    rule: IncomingRule;
    /** open: not asked yet or being asked; passed: typed; off: the rule does not ask for it */
    pin: 'open' | 'passed' | 'off';
    /** Runs while the PIN is asked, all commands wait for it */
    pinAsked: Promise<boolean> | null;
}

/** One row of the table "Incoming calls" */
export interface IncomingRule {
    /** action script: the script that gets the call (script.js.…); empty = any script with the trigger */
    script?: string;
    /** Pattern of the caller number (* any digits, ? one digit); "*" alone = every caller, also without number */
    number: string;
    action: 'agent' | 'ignore' | 'reject' | 'voicemail' | 'script';
    /** Language of the conversation (de, en, ru …); '' = the language of the system */
    language?: string;
    /** Own greeting; '' = the built-in one */
    greeting?: string;
    /** Ask for the PIN of the settings before the agent or the script (default true) */
    pin?: boolean;
    /** The PIN was typed in this call already (rule of a script): not asked again */
    pinPassed?: boolean;
    /** Handed over by a script (route "agent"): without a PIN in the settings the agent is refused */
    fromScript?: boolean;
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

/** How an own call gets the line (only one call at a time) */
export interface LineRequest {
    /** Ends a running call (after a notice) instead of waiting for its end */
    priority?: boolean;
    /** Seconds to wait for a free line; default: the setting, 0 = BUSY at once */
    waitSec?: number;
    /** Called when the phone dials */
    onCall?: (call: Call) => void;
}

/** One call or ask that wants the line; an ask keeps it for its whole list of numbers */
interface Ticket {
    priority: boolean;
}

export interface CallRequest extends AudioRequest, LineRequest {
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

export interface AskRequest extends AudioRequest, LineRequest {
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
    /** Priority calls have a limit of their own: ordinary calls cannot use it up */
    private readonly priorityLimit: RateLimit;
    private readonly talk: ((call: Call, rule: IncomingRule, context?: TalkContext) => Promise<void>) | null;
    private readonly voicemail: ((call: Call, rule: IncomingRule) => Promise<void>) | null;
    private readonly scriptPin: ((call: Call, rule: IncomingRule) => Promise<boolean>) | null;
    private readonly mailbox:
        ((call: Call, rule: IncomingRule, callBack: MailboxCallBack | null) => Promise<MailboxResult>) | null;
    private readonly maxTimers = new WeakMap<Call, unknown>();
    private readonly stt: Transcriber | null;
    current: Call | null = null;
    /** The incoming call the scripts route (rule action "script") */
    private routed: Routed | null = null;
    /** Commands of scripts for calls that are over, by call id ('' = without one) */
    private readonly lateCommands = new Map<string, number>();
    /** Further calls of the phone: the second leg of a transfer */
    private readonly legs = new Map<string, Call>();
    /** The current call while it only rings for the answering machine: an own call may take the line */
    private waiting: Call | null = null;
    /** Who has the line, also between two numbers of an ask */
    private holder: Ticket | null = null;
    /** Calls of a priority request: never interrupted */
    private readonly protectedCalls = new WeakSet<Call>();
    /** Calls a priority request ended */
    private readonly interrupted = new WeakSet<Call>();
    /** Requests that wait for the line */
    private readonly queue: Array<{ priority: boolean; wake: () => void }> = [];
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
        /** A script lets the caller listen to the answering machine */
        mailbox?: (call: Call, rule: IncomingRule, callBack: MailboxCallBack | null) => Promise<MailboxResult>;
        /** Asks for the PIN before a script gets the caller; false = not passed, the call was hung up */
        scriptPin?: (call: Call, rule: IncomingRule) => Promise<boolean>;
        /** Speech recognition for spoken answers of ask */
        stt?: Transcriber;
    }) {
        super();
        this.talk = opts.talk || null;
        this.voicemail = opts.voicemail || null;
        this.mailbox = opts.mailbox || null;
        this.scriptPin = opts.scriptPin || null;
        this.stt = opts.stt || null;
        this.config = opts.config;
        this.timers = opts.timers;
        this.log = opts.log;
        this.audio = opts.audio;
        this.limit = new RateLimit(opts.config.callsPerHour);
        this.priorityLimit = new RateLimit(opts.config.callsPerHour);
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
        this.wakeQueue(); // they see the closing and give up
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
        const leg = callId ? this.legs.get(callId) : undefined;
        if (leg) {
            leg.onRequest(req, reply);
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
        if (action === 'script') {
            this.toScripts(req, reply, number, name, who, rule as IncomingRule);
            return;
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
                try {
                    await this.talk?.(call, rule as IncomingRule);
                } catch (e) {
                    // hanging up while the speech is made is normal; the call still belongs into the history
                    const text = `Call from ${who}: ${(e as Error).message}`;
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
        this.voicemailLater(call, who, rule, clamp(this.config.voicemailRingSec, 0, 120, 20));
    }

    /**
     * Lets a ringing call ring for the given time, then the answering machine takes it.
     */
    private voicemailLater(call: Call, who: string, rule: IncomingRule, ringSec: number): void {
        this.waiting = call;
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

    /**
     * Hands a new incoming call to the scripts (rule action "script"): it rings, the state call.incoming names it,
     * and a script decides with sendTo "route". When no script takes it in time, the default action of the settings
     * applies, so no call is lost while the scripts are stopped.
     */
    private toScripts(
        req: sip.SipMessage,
        reply: Reply,
        number: string,
        name: string,
        who: string,
        rule: IncomingRule,
    ): void {
        const call = Call.incoming(this.callOptions(number), req, reply);
        this.track(call);
        const r: Routed = {
            call,
            taken: false,
            digits: [],
            busy: false,
            waitTimer: null,
            idleTimer: null,
            fallback: () => undefined,
            since: Date.now(),
            rule,
            pin: rule.pin !== false && this.scriptPin ? 'open' : 'off',
            pinAsked: null,
        };
        if (r.pin === 'open') {
            call.secretDigits = true; // keys pressed before the prompt may be the PIN already
        }
        // the answering machine of the default action records the call itself
        let recordedElsewhere = false;
        this.routed = r;
        this.lateCommands.delete('');
        call.on('dtmf', (d: string) => {
            if (r.pin !== 'open') {
                r.digits.push(d); // the PIN itself is never a key of the menu
            }
        });
        this.log.info(`Incoming call from ${who}: handed to the scripts (rule ${rule.number})`);
        void call.ended.then(() => {
            this.timers.clearTimeout(r.waitTimer);
            this.timers.clearTimeout(r.idleTimer);
            if (this.routed === r) {
                this.routed = null;
            }
            if (!recordedElsewhere) {
                this.done(call, { label: 'script' });
            }
        });
        r.fallback = (): void => {
            this.timers.clearTimeout(r.waitTimer);
            if (r.taken || call.state !== 'ringing') {
                return;
            }
            r.taken = true;
            const action = this.config.incomingDefault || 'ignore';
            this.log.info(`Call from ${who}: no script took it, default action ${action}`);
            if (action === 'voicemail' && this.voicemail) {
                recordedElsewhere = true;
                const ringSec = clamp(this.config.voicemailRingSec, 0, 120, 20);
                this.voicemailLater(
                    call,
                    who,
                    { number: '*', action: 'voicemail' },
                    Math.max(0, ringSec - ROUTE_WAIT_MS / 1000),
                );
            } else if (action === 'reject') {
                call.reject(603, 'Decline', 'rejected', 'no script, default action');
            } else {
                call.reject(480, 'Temporarily Unavailable', 'rejected', 'no script, default action');
            }
        };
        r.waitTimer = this.timers.setTimeout(() => r.fallback(), ROUTE_WAIT_MS);
        this.emit('incoming', {
            id: call.id,
            number,
            name,
            time: Date.now(),
            script: String(rule.script || '').trim(),
        } satisfies IncomingEvent);
    }

    /**
     * The PIN of the rule, before the script gets the caller. The number of a caller can be faked, and what a menu does
     * is as open as the rule.
     */
    private async askScriptPin(r: Routed): Promise<boolean> {
        this.timers.clearTimeout(r.idleTimer);
        let passed = false;
        try {
            passed = (await this.scriptPin?.(r.call, r.rule)) === true;
        } catch (e) {
            // e.g. no speech for the prompt: without the PIN nobody gets to the menu
            if (r.call.state === 'connected') {
                this.log.warn(
                    `Call from ${r.call.number || 'unknown'}: the PIN was not asked: ${(e as Error).message}`,
                );
            }
        }
        if (passed && r.call.state === 'connected') {
            r.pin = 'passed';
            return true;
        }
        if (r.call.state === 'connected') {
            await r.call.hangup();
        }
        return false;
    }

    /** A connected call of the scripts without commands is hung up after a while (a script that stopped) */
    private touchRoute(r: Routed): void {
        this.timers.clearTimeout(r.idleTimer);
        r.idleTimer = this.timers.setTimeout(() => {
            if (!r.busy && r.call.state === 'connected') {
                this.log.info(
                    `Call with ${r.call.number || 'unknown'}: no script command for ${ROUTE_IDLE_MS / 1000} s, hanging up`,
                );
                r.call.hangup().catch((e: Error) => this.log.debug(`Hangup: ${e.message}`));
            }
        }, ROUTE_IDLE_MS);
    }

    /** The script of a call cannot take it (missing or stopped): the default action at once */
    noScript(id: string): void {
        if (this.routed && this.routed.call.id === id) {
            this.routed.fallback();
        }
    }

    /**
     * A command of a script for the call it was handed. A script that goes on and on after the end of the call gets its
     * answers late, otherwise its loop keeps both processes busy.
     */
    async route(m: RouteRequest): Promise<Record<string, unknown>> {
        const res = await this.routeNow(m);
        const id = String(m.call || '');
        const r = this.routed;
        if (!res.error || (r && r.call.state !== 'ended' && (!id || id === r.call.id))) {
            return res;
        }
        const count = (this.lateCommands.get(id) || 0) + 1;
        this.lateCommands.set(id, count);
        if (this.lateCommands.size > 20) {
            this.lateCommands.delete(this.lateCommands.keys().next().value as string);
        }
        if (count <= ROUTE_LATE_MAX) {
            return res;
        }
        if (count === ROUTE_LATE_MAX + 1) {
            this.log.warn(
                `A script sent more than ${ROUTE_LATE_MAX} commands for a call that is over and gets its answers late ` +
                    'from now on. Probably a loop of its voice menu does not end when the caller hangs up: ' +
                    'leave the loop when no key was pressed, then restart the javascript instance.',
            );
        }
        await new Promise<void>(resolve => this.timers.setTimeout(() => resolve(), ROUTE_LATE_MS));
        return res;
    }

    /**
     * Answer, play, ask for a key, put through, agent, answering machine or end. Long actions answer when they are over.
     */
    private async routeNow(m: RouteRequest): Promise<Record<string, unknown>> {
        const r = this.routed;
        if (!r || (m.call && m.call !== r.call.id)) {
            return { error: 'No such call (it ended or was not handed to the scripts)', reason: 'NOT_FOUND' };
        }
        const call = r.call;
        r.taken = true;
        this.timers.clearTimeout(r.waitTimer);
        if (call.state === 'ended') {
            return { error: 'The call has ended', reason: 'NOT_CONNECTED' };
        }
        const needsLine = ['play', 'digit', 'transfer', 'agent', 'voicemail', 'mailbox'].includes(m.action);
        if ((m.action === 'answer' || needsLine) && call.state === 'ringing') {
            if (this.waiting === call) {
                this.waiting = null;
            }
            // answered within a few ms, the Telekom (mobile callers over VoLTE) hangs up at once with a BYE
            const rest = ROUTE_MIN_RING_MS - (Date.now() - r.since);
            if (rest > 0) {
                await new Promise<void>(resolve => this.timers.setTimeout(() => resolve(), rest));
            }
            if (call.state !== 'ringing') {
                return { error: 'The call has ended', reason: 'NOT_CONNECTED' };
            }
            if (!(await call.answer())) {
                return { error: 'The call could not be answered', reason: 'FAILED' };
            }
            await this.pause(call, 300);
        }
        if (needsLine && call.state !== 'connected') {
            return { error: 'The call has ended', reason: 'NOT_CONNECTED' };
        }
        // leaving a message and hanging up need no PIN, everything else waits for it
        if (r.pin === 'open' && (m.action === 'answer' || (needsLine && m.action !== 'voicemail'))) {
            if (!(await (r.pinAsked ??= this.askScriptPin(r)))) {
                return { error: 'The caller did not pass the PIN', reason: 'NOT_CONNECTED' };
            }
        }
        this.touchRoute(r);
        try {
            switch (m.action) {
                case 'answer':
                    return { ok: true };
                case 'play':
                    return await this.routePlay(r, m);
                case 'digit':
                    return { ok: true, digit: await this.routeDigit(r, clamp(m.timeoutSec, 1, 300, 10)) };
                case 'transfer':
                    r.busy = true;
                    return await this.transfer(r, m);
                case 'agent':
                    if (!this.talk) {
                        return { error: 'No agent is set', reason: 'NOT_SUPPORTED' };
                    }
                    r.busy = true;
                    await this.talk(call, {
                        number: '*',
                        action: 'agent',
                        pin: m.pin !== false || r.pin === 'passed',
                        pinPassed: r.pin === 'passed',
                        language: m.language || '',
                        fromScript: true,
                    });
                    return { ok: true };
                case 'voicemail':
                    if (!this.voicemail) {
                        return { error: 'The answering machine is off', reason: 'NOT_SUPPORTED' };
                    }
                    r.busy = true;
                    await this.voicemail(call, { number: '*', action: 'voicemail', greeting: m.text || '' });
                    if (call.state === 'connected') {
                        await call.hangup();
                    }
                    return { ok: true };
                case 'mailbox': {
                    if (!this.mailbox) {
                        return { error: 'Listening to the answering machine is off', reason: 'NOT_SUPPORTED' };
                    }
                    r.busy = true;
                    const pin = m.pin !== false || r.pin === 'passed';
                    let mode = m.callBack || 'allowed';
                    if (mode === 'all' && !pin) {
                        this.log.warn(
                            'Answering machine of a script: calling back all numbers needs the PIN, only allowed numbers are called back',
                        );
                        mode = 'allowed';
                    }
                    const callBack: MailboxCallBack | null =
                        mode === 'off'
                            ? null
                            : {
                                  canCall: number => this.mayPutThrough(cleanNumber(number), mode === 'all').ok,
                                  call: async number => {
                                      const res = await this.transfer(
                                          r,
                                          { action: 'transfer', to: number, ringSec: m.ringSec },
                                          { anyNumber: mode === 'all', keepCaller: true },
                                      );
                                      return call.state !== 'connected'
                                          ? 'ended'
                                          : res.answered === true
                                            ? 'answered'
                                            : 'no-answer';
                                  },
                              };
                    const result = await this.mailbox(
                        call,
                        {
                            number: '*',
                            action: 'voicemail',
                            pin,
                            pinPassed: r.pin === 'passed',
                            language: m.language || '',
                            fromScript: true,
                        },
                        callBack,
                    );
                    // the keys of the answering machine are not answers to the next question of the script
                    r.digits.length = 0;
                    return result === 'back'
                        ? { ok: true }
                        : result === 'noPin'
                          ? { error: 'No agent PIN is set', reason: 'NO_PIN' }
                          : { error: 'The call has ended', reason: 'NOT_CONNECTED' };
                }
                case 'end':
                    if (call.state === 'ringing') {
                        const [status, reason] =
                            m.how === 'reject'
                                ? [603, 'Decline']
                                : m.how === 'busy'
                                  ? [486, 'Busy Here']
                                  : [480, 'Temporarily Unavailable'];
                        call.reject(status, reason, 'rejected', `script: ${m.how || 'others'}`);
                    } else {
                        await call.hangup();
                    }
                    return { ok: true };
                default:
                    return { error: `Unknown action ${String(m.action)}`, reason: 'BAD_REQUEST' };
            }
        } finally {
            r.busy = false;
            this.touchRoute(r);
        }
    }

    /**
     * Plays a text or a file with a pause after it; a key ends it early and is kept for the next question. A key
     * pressed before skips the message, so a menu of several messages stops at the first key.
     */
    private async routePlay(r: Routed, m: RouteRequest): Promise<Record<string, unknown>> {
        let audio: Int16Array;
        try {
            audio = await this.audio.load(m);
        } catch (e) {
            return { error: (e as Error).message, reason: 'BAD_REQUEST' };
        }
        const rtp = r.call.rtp;
        if (!rtp) {
            return { error: 'The call has ended', reason: 'NOT_CONNECTED' };
        }
        if (m.stopOnDigit !== false && r.digits.length) {
            return { ok: true, skipped: true };
        }
        const stop = (): void => rtp.stopPlaying();
        if (m.stopOnDigit !== false) {
            r.call.on('dtmf', stop);
        }
        try {
            // time to think between the parts of a menu
            await rtp.play(concat(audio, silence(ROUTE_PAUSE_MS)));
        } catch {
            return { error: 'The call ended while it was spoken', reason: 'NOT_CONNECTED' };
        } finally {
            r.call.removeListener('dtmf', stop);
        }
        return { ok: true };
    }

    /** The next key: one pressed already (during the message), else the first within the time; '' = none */
    private routeDigit(r: Routed, sec: number): Promise<string> {
        if (r.digits.length) {
            return Promise.resolve(r.digits.shift() as string);
        }
        return new Promise(resolve => {
            const timer: { id?: unknown } = {};
            const h: { key?: () => void; end?: () => void } = {};
            const finish = (d: string): void => {
                this.timers.clearTimeout(timer.id);
                r.call.removeListener('dtmf', h.key as () => void);
                r.call.removeListener('end', h.end as () => void);
                resolve(d);
            };
            const onKey = (): void => finish(r.digits.shift() || '');
            const onEnd = (): void => finish('');
            h.key = onKey;
            h.end = onEnd;
            timer.id = this.timers.setTimeout(() => finish(''), sec * 1000);
            r.call.on('dtmf', onKey);
            r.call.once('end', onEnd);
        });
    }

    /** May a call be put through to this number: allow list or contacts, or any number but emergency numbers */
    private mayPutThrough(number: string, anyNumber = false): { ok: boolean; error?: string } {
        if (!number) {
            return { ok: false, error: 'No number to put through to' };
        }
        const verdict = checkNumber(number, this.config.allowList);
        if (
            verdict.ok ||
            (verdict.reason === 'NOT_ALLOWED' && !isEmergency(number) && (anyNumber || this.contactOf(number)))
        ) {
            return { ok: true };
        }
        return { ok: false, error: verdict.error };
    }

    /**
     * Puts the caller through: a second call with the ringing tone for the caller, then both joined (the audio of each
     * is passed to the other). Without keepCaller both end together; with it the caller stays on the line when the other
     * side hangs up. It counts for the calls per hour like every own call: any caller of a menu can start it.
     */
    private async transfer(
        r: Routed,
        m: RouteRequest,
        o: { anyNumber?: boolean; keepCaller?: boolean } = {},
    ): Promise<Record<string, unknown>> {
        const a = r.call;
        const number = cleanNumber(m.to);
        if (!number) {
            return { error: 'No number to put through to', reason: 'BAD_REQUEST' };
        }
        const verdict = this.mayPutThrough(number, o.anyNumber);
        if (!verdict.ok) {
            return { error: verdict.error, reason: 'NOT_ALLOWED' };
        }
        if (!this.limit.take()) {
            this.log.warn(`Not put through to ${number}: more than ${this.config.callsPerHour} calls in one hour`);
            return { ...this.hourlyLimit() };
        }
        const b = new Call(this.callOptions(number));
        this.legs.set(b.callId, b);
        void b.ended.then(() => this.legs.delete(b.callId));
        // the caller hangs up while it rings there: cancel the second call
        const onCallerGone = (): void => {
            if (b.state === 'dialing' || b.state === 'ringing') {
                b.cancel('cancelled');
            }
        };
        a.once('end', onCallerGone);
        let ringing = true;
        const ring = async (): Promise<void> => {
            // German ringing tone: 425 Hz, 1 s on, 4 s off
            while (ringing && a.state === 'connected' && a.rtp) {
                await a.rtp.play(concat(tone(425, 1000, 0.15), silence(4000))).catch(() => undefined);
            }
        };
        void ring();
        this.log.info(`Putting ${a.number || 'the caller'} through to ${number}`);
        const answered = await b.dial(clamp(m.ringSec, 5, 120, 30)).catch(() => false);
        ringing = false;
        a.rtp?.stopPlaying();
        a.removeListener('end', onCallerGone);
        if (!answered || a.state !== 'connected' || !a.rtp || !b.rtp) {
            if (b.state === 'connected') {
                await b.hangup();
            }
            await b.ended;
            this.record({
                direction: 'out',
                number,
                name: '',
                result: b.result,
                seconds: b.seconds,
                label: 'transfer',
            });
            const result = a.state !== 'connected' ? 'cancelled' : b.result || 'no-answer';
            this.log.info(`Putting through to ${number}: ${result}`);
            return { ok: true, result, answered: false };
        }
        const ar = a.rtp;
        const br = b.rtp;
        const toB = (pcm: Int16Array): void => br.feed(pcm);
        const toA = (pcm: Int16Array): void => ar.feed(pcm);
        ar.on('audio', toB);
        br.on('audio', toA);
        this.setLimit(b, this.config.maxTalkSec ?? 900);
        this.log.info(`${a.number || 'The caller'} is connected with ${number}`);
        await Promise.race([a.ended, b.ended]);
        ar.removeListener('audio', toB);
        br.removeListener('audio', toA);
        this.clearLimit(b);
        for (const c of o.keepCaller ? [b] : [a, b]) {
            if (c.state === 'connected') {
                await c.hangup().catch(() => undefined);
            }
        }
        await b.ended;
        this.record({
            direction: 'out',
            number,
            name: b.name,
            result: b.result,
            seconds: b.seconds,
            label: 'transfer',
        });
        return { ok: true, result: 'answered', answered: true, seconds: b.seconds };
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
     *
     * @param number the clean number
     * @param ticket the request; the line it holds is not busy for it
     */
    private refuse(number: string, ticket?: Ticket): Failure | null {
        if (!this.registered || this.ua.closing) {
            return { error: `The phone is not registered (${this.ua.status})`, reason: 'NOT_CONNECTED' };
        }
        const verdict = checkNumber(number, this.config.allowList);
        if (!verdict.ok && !(verdict.reason === 'NOT_ALLOWED' && this.contactOf(number) && !isEmergency(number))) {
            return { error: verdict.error, reason: verdict.reason };
        }
        if ((this.current && this.current !== this.waiting) || (this.holder && this.holder !== ticket)) {
            return { error: 'A call is already running', reason: 'BUSY' };
        }
        return null;
    }

    /** The first check of a request: what waiting would not change is refused before the speech is made */
    private refuseNow(number: string, m: LineRequest): Failure | null {
        const no = this.refuse(number);
        return no?.reason === 'BUSY' && (m.priority === true || this.waitSec(m) > 0) ? null : no;
    }

    private waitSec(m: LineRequest): number {
        return clamp(m.waitSec, 0, 3600, m.priority === true ? PRIORITY_WAIT_SEC : (this.config.busyWaitSec ?? 0));
    }

    /**
     * Dials as soon as the line is free; a priority request ends the running call for it.
     *
     * @param number the clean number
     * @param m the request
     * @param ticket keeps the line until release()
     * @param leastSec wait at least this long
     */
    private async place(
        number: string,
        m: LineRequest & { ringSec?: number },
        ticket: Ticket,
        leastSec = 0,
    ): Promise<Call | Failure> {
        const until = Date.now() + Math.max(this.waitSec(m), leastSec) * 1000;
        const ended = new Set<Call>();
        for (let first = true; ; first = false) {
            const no = this.refuse(number, ticket);
            if (!no) {
                // no await between the check and dial(): nobody else can take the line
                const limit = ticket.priority ? this.priorityLimit : this.limit;
                if (!limit.take()) {
                    return this.hourlyLimit();
                }
                this.holder = ticket;
                return this.dial(number, m, ticket.priority);
            }
            if (no.reason !== 'BUSY') {
                return no;
            }
            if (ticket.priority && (!this.holder?.priority || this.holder === ticket)) {
                const running = this.current === this.waiting ? null : this.current;
                if (!running) {
                    this.holder = ticket; // an ask between two numbers
                    continue;
                }
                if (!this.protectedCalls.has(running) && !ended.has(running)) {
                    this.holder = ticket;
                    ended.add(running);
                    await this.interrupt(running);
                    continue;
                }
            }
            const left = until - Date.now();
            if (left <= 0) {
                return no;
            }
            if (first) {
                this.log.info(`Call to ${number}: the line is busy, waiting`);
            }
            await this.lineFree(ticket.priority, left);
        }
    }

    /** The request is done: the next one may have the line */
    private release(ticket: Ticket): void {
        if (this.holder === ticket) {
            this.holder = null;
        }
        this.wakeQueue();
    }

    /** Resolves when the line may be free, or after the time */
    private lineFree(priority: boolean, ms: number): Promise<void> {
        return new Promise(resolve => {
            const timer: { id?: unknown } = {};
            const entry = {
                priority,
                wake: (): void => {
                    this.timers.clearTimeout(timer.id);
                    const i = this.queue.indexOf(entry);
                    if (i >= 0) {
                        this.queue.splice(i, 1);
                    }
                    resolve();
                },
            };
            timer.id = this.timers.setTimeout(entry.wake, ms);
            this.queue.push(entry);
        });
    }

    /** All waiting requests look again, priority first, then in their order: the first one gets the line */
    private wakeQueue(): void {
        const all = [...this.queue];
        for (const e of [...all.filter(x => x.priority), ...all.filter(x => !x.priority)]) {
            e.wake();
        }
    }

    /**
     * Ends a running call for a priority request; who is on the line hears why.
     */
    private async interrupt(call: Call): Promise<void> {
        this.log.info(`Call with ${call.number || 'unknown'}: ended for an important call`);
        this.interrupted.add(call);
        const why = 'the line was needed for an important call';
        if (call.state !== 'connected') {
            if (call.direction === 'in') {
                call.reject(480, 'Temporarily Unavailable', 'missed', why);
            } else {
                call.cancel('cancelled');
            }
            await Promise.race([call.ended, this.delay(5000)]);
            return;
        }
        const notice = await Promise.race([this.interruptNotice(call), this.delay(4000).then(() => null)]);
        // the state changes while the speech is made
        if (notice && (call.state as string) === 'connected' && call.rtp) {
            const said = call.rtp.playLast(concat(notice, silence(200))).catch(() => undefined);
            await Promise.race([said, this.delay(10_000)]);
        }
        const result: CallResult | undefined = call.direction === 'out' ? 'cancelled' : undefined;
        void call.hangup(result, why).catch((e: Error) => this.log.debug(`Hangup: ${e.message}`));
        await Promise.race([call.ended, this.delay(2000)]);
        await call.hangup(result, why); // no answer to the BYE: the line is needed now
    }

    /** "This call is ended now" in the language of the person on the line */
    private interruptNotice(call: Call): Promise<Int16Array | null> {
        const rule = call.direction === 'in' ? matchRule(call.number, this.config.incomingRules || []) : null;
        const language =
            rule?.language || this.contactOf(cleanNumber(call.number))?.language || this.config.language || 'en';
        return this.audio.load({ text: phrasesFor(language).interrupted, language }).catch(() => null);
    }

    /** An important call while somebody is on the line: makes the notice together with the message, not after it */
    private prepareInterrupt(m: { priority?: boolean }): void {
        if (m.priority === true && this.current?.state === 'connected') {
            void this.interruptNotice(this.current);
        }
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
        const no = this.refuseNow(number, m);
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
                this.prepareInterrupt(m);
                audio = await this.audio.load(m);
            } catch (e) {
                return { error: (e as Error).message, reason: 'BAD_REQUEST' };
            }
        }
        const ticket: Ticket = { priority: m.priority === true };
        const call = await this.place(number, m, ticket);
        if ('error' in call) {
            this.release(ticket);
            return call;
        }
        try {
            await this.speak(call, audio, m);
            await call.ended;
            return this.done(call);
        } finally {
            this.release(ticket);
        }
    }

    /** The message of call, then the end of the call */
    private async speak(call: Call, audio: Int16Array | null, m: CallRequest): Promise<void> {
        const repeat = clamp(m.repeat, 1, 10, 1);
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
                priority: m.priority,
                waitSec: m.waitSec,
                onCall: m.onCall,
                context: { message, name: contact?.name },
            });
            return res;
        }
        let audio: Int16Array;
        try {
            // without an own text the person is greeted, so the PIN prompt that follows has a start
            this.prepareInterrupt(m);
            audio = await this.audio.load({
                text: message || introFor(language, contact?.name),
                voice: m.voice,
                language: m.language,
            });
        } catch (e) {
            return { error: (e as Error).message, reason: 'BAD_REQUEST' };
        }
        const ticket: Ticket = { priority: m.priority === true };
        const call = await this.place(number, m, ticket);
        if ('error' in call) {
            this.release(ticket);
            return call;
        }
        try {
            if (call.state === 'connected') {
                try {
                    await this.pause(call, this.startDelay(m.startDelayMs));
                    await call.rtp?.play(concat(audio, silence(400)));
                } catch {
                    // hung up while it was spoken
                }
            }
            if (call.state !== 'connected' || this.interrupted.has(call)) {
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
        } finally {
            this.release(ticket);
        }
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
            this.prepareInterrupt(m);
            audio = await this.audio.load(m);
            if (m.confirmText) {
                confirm = await this.audio.load({ text: m.confirmText, voice: m.voice, language: m.language });
            }
        } catch (e) {
            return { error: (e as Error).message, reason: 'BAD_REQUEST' };
        }
        const ticket: Ticket = { priority: m.priority === true };
        try {
            return await this.askAll(m, numbers, { audio, confirm, answers, agentDigit, ticket });
        } finally {
            this.release(ticket);
        }
    }

    /** The calls of ask, one number after another */
    private async askAll(
        m: AskRequest,
        numbers: string[],
        o: {
            audio: Int16Array;
            confirm: Int16Array;
            answers: Record<string, string> | null;
            agentDigit: string;
            ticket: Ticket;
        },
    ): Promise<AskAnswer | Failure> {
        const { audio, confirm, answers, agentDigit, ticket } = o;
        const repeat = clamp(m.repeat, 1, 10, 3);
        const timeoutSec = clamp(m.timeoutSec, 10, 600, 45);
        const confirmDelay = clamp(
            m.confirmDelayMs,
            0,
            MAX_DELAY_MS,
            clamp(this.config.confirmDelayMs, 0, MAX_DELAY_MS, 0),
        );
        const attempts: Attempt[] = [];
        let busy: Failure | null = null;
        let called = false;
        const left = [...numbers];
        for (let resumes = 0, leastSec = 0; left.length;) {
            const number = left.shift() as string;
            const call = await this.place(number, m, ticket, leastSec);
            if ('error' in call) {
                attempts.push({ number, result: 'failed', error: call.error });
                if (call.reason !== 'BUSY') {
                    return { ...call, attempts };
                }
                busy = call;
                continue;
            }
            called = true;
            leastSec = 0;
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
            const cut = !answer && this.interrupted.has(call);
            attempts.push({
                number,
                result: done.result,
                seconds: done.seconds,
                ...(cut ? { error: 'Interrupted by an important call' } : {}),
            });
            if (cut && resumes < MAX_RESUMES) {
                // nobody confirmed because the phone hung up: the same number again when the line is free
                resumes++;
                leastSec = RESUME_WAIT_SEC;
                left.unshift(number);
                continue;
            }
            if (answer) {
                return { answer, label, ...(text ? { text } : {}), number, call: call.id, attempts };
            }
        }
        return busy && !called ? { ...busy, attempts } : { error: 'Nobody confirmed', reason: 'NO_ANSWER', attempts };
    }

    /**
     * Goes on with a call of ask as a conversation with the agent, in the background: the caller of ask has its
     * answer already, the result of the call follows in the history and in call.result.
     */
    private handOver(
        call: Call,
        o: { language?: string; greeting?: string; pin: boolean; context: TalkContext; answer: string; label: string },
    ): void {
        const number = call.number;
        this.protectedCalls.delete(call); // a conversation now: another alarm may end it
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

    /**
     * Plays the message and waits for a digit, or — with speech — also for a spoken answer in the pauses.
     */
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
    private async dial(
        number: string,
        m: { ringSec?: number; onCall?: (call: Call) => void },
        priority: boolean,
    ): Promise<Call> {
        // an alarm must not wait until the answering machine is done: leave the ringing call to the other phones
        this.waiting?.reject(480, 'Temporarily Unavailable', 'missed', 'the line was needed for an own call');
        const call = new Call(this.callOptions(number));
        if (priority) {
            this.protectedCalls.add(call);
        }
        this.track(call);
        m.onCall?.(call);
        this.log.info(`Calling ${number}`);
        await call.dial(clamp(m.ringSec, 5, 300, this.config.ringSec));
        return call;
    }

    private callOptions(number: string): ConstructorParameters<typeof Call>[0] {
        return {
            ua: this.ua,
            number,
            codecs: this.config.codecs,
            dtmfMode: this.config.dtmfMode,
            dtmfTones: this.config.dtmfTones,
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
                this.wakeQueue();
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
                `${call.reason ? ` (${call.reason})` : ''}, ${call.seconds} s${call.codec ? `, ${call.codec}` : ''}`,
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
