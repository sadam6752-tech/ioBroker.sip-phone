/*
 * ioBroker.sip-phone: a lightweight SIP phone without Asterisk or Docker. It registers as an IP phone at the
 * FRITZ!Box, calls numbers, speaks text (TTS of ioBroker.voice) or plays audio, waits for a confirmation digit or
 * word, and takes incoming calls for a conversation with the AI agent (pi-agent) or for commands to
 * ioBroker.smart-text2command.
 */

import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as utils from '@iobroker/adapter-core';
import ffmpegStatic from 'ffmpeg-static';
import {
    Phone,
    type AskRequest,
    type AudioRequest,
    type CallRequest,
    type IncomingEvent,
    type IncomingRule,
    type MailboxCallBack,
    type MailboxResult,
    type RouteRequest,
    type TalkContext,
} from './lib/phone';
import { runDialog, type AgentAnswer, type DialogDeps } from './lib/dialog';
import { getCredentials } from '@iobroker/adapter-core/credentials';
import { keySourceOf, resolveApiKey } from './lib/api-key';
import {
    genderNote,
    greetingFor,
    phrasesFor,
    withFallback,
    httpTranscriber,
    serverSttModels,
    voiceTranscriber,
    byLanguage,
    sttRowsOf,
    toWav,
    type Transcriber,
} from './lib/speech';
import { AGENT_KEY, MAILBOX_KEY, mailboxOffer, runMailbox } from './lib/mailbox';
import { helpAnswer } from './lib/help';
import { textCommandAsker, textCommandSpeaks } from './lib/text-command';
import { loadFile, synthesize, type MediaHost } from './lib/media';
import { findSelectOptions } from './lib/sayit';
import {
    DEFAULT_MODEL,
    DEFAULT_STT_MODEL,
    OPENAI_URL,
    OPENROUTER_URL,
    openRouterModels,
    serverSynthesize,
    voicesForLanguage,
    type ServerTts,
    type SpeechProvider,
} from './lib/tts-server';
import { cleanNumber } from './lib/policy';
import { TtsCache } from './lib/tts-cache';
import { askPin, keepPinForAgent, LOCK_PER_NUMBER, LOCK_TOTAL, PIN_TRIES, PinGuard, pinOf } from './lib/pin';
import { contactsOf, rulesOf } from './lib/rules';
import { alarmsOf, AlarmWatch, confirmation, fillText, type Alarm } from './lib/alarms';
import { RegistrationWatch } from './lib/registration-watch';
import { scriptChoices } from './lib/scripts';
import { concat, encodeMp3WithFfmpeg, RATE, silence } from './lib/audio/pcm';
import {
    addMessage,
    beep,
    captureAudio,
    messageFile,
    messagesOf,
    MIN_LEVEL,
    MIN_SPEECH_MS,
    recordMessage,
    removeMessages,
    speechMsOf,
    strangersAgent,
    updateMessage,
    type VoicemailMessage,
} from './lib/voicemail';
import type { Call } from './lib/call';
import { CODECS, type CodecName } from './lib/sip/sdp';
import type { StatusEvent } from './lib/sip/ua';
import type { Timers } from './lib/types';

/** After this long a call or ask answers {ok, pending} and goes on in the background (catalog rule 9) */
const PENDING_AFTER_MS = 15_000;
/** Next try after a failed start */
const START_RETRY_MS = 60_000;

type Answer = Record<string, unknown>;

/** The used resources registry of js-controller 8, missing in the typings of 7 */
interface UsedResources {
    supportsFeature?: (feature: string) => boolean;
    registerUsedResource?: (type: string, payload: Record<string, unknown>) => Promise<unknown>;
}

class SipPhone extends utils.Adapter {
    private phone: Phone | null = null;
    /** Wrong PINs of incoming calls */
    private readonly pinGuard = new PinGuard();
    private durationTimer: ioBroker.Interval | undefined = undefined;
    private idleTimer: ioBroker.Timeout | undefined = undefined;
    /** Text or file written to call.say / call.play without a call: used by the next call.dial */
    private pending = { text: '', file: '', until: 0 };
    /** Changes of the list of the answering machine, one after the other */
    private voicemailChain: Promise<unknown> = Promise.resolve();
    private startTimer: ioBroker.Timeout | undefined = undefined;
    private startError = '';
    private readyDone: () => void = () => undefined;
    private readonly ready = new Promise<void>(resolve => (this.readyDone = resolve));
    private alarms: AlarmWatch | null = null;
    private registration: RegistrationWatch | null = null;
    /** Names of the states of the alarms, for their texts */
    private readonly alarmNames = new Map<string, string>();
    /** Speech already synthesized: an alarm says the same text again and again */
    private readonly tts = new TtsCache();
    /** Language of the ioBroker system, for conversations without a language of their own */
    private systemLanguage = 'en';

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'sip-phone' });
        this.on('ready', () => {
            void this.background(this.onReady());
        });
        this.on('stateChange', (id, state) => {
            void this.background(this.onStateChange(id, state));
        });
        this.on('message', obj => {
            void this.background(this.onMessage(obj));
        });
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Runs a task without waiting and logs its failure.
     */
    private background(task: Promise<unknown>): Promise<unknown> {
        return task.catch((e: Error) => this.log.warn(`${e?.message || String(e)}`));
    }

    private async onReady(): Promise<void> {
        try {
            await this.setState('info.connection', false, true);
            await this.setState('call.state', 'idle', true);
            const c = this.config;
            const domain = String(c.domain || '').trim();
            // an online provider may know the line without a password (Telekom) and find its servers by DNS SRV
            if (!(c.registrar || domain) || !c.username || (!c.password && !domain)) {
                await this.setState('info.status', 'not configured', true);
                this.log.warn('Registrar, user name and password of the IP phone are needed (adapter settings)');
                return;
            }
            const codecs = String(c.codecs || 'PCMA,PCMU')
                .split(',')
                .map(s => s.trim().toUpperCase())
                .filter((s): s is CodecName => s in CODECS);
            const rtpPortMin = int(c.rtpPortMin, 1024, 65534, 40000);
            const sys = await this.getForeignObjectAsync('system.config');
            this.systemLanguage = String(sys?.common?.language || 'en');
            const timers: Timers = {
                setTimeout: (fn, ms) => this.setTimeout(fn, ms),
                clearTimeout: t => t && this.clearTimeout(t as ioBroker.Timeout),
                setInterval: (fn, ms) => this.setInterval(fn, ms),
                clearInterval: t => t && this.clearInterval(t as ioBroker.Interval),
            };
            const phone = new Phone({
                config: {
                    registrar: String(c.registrar || '').trim(),
                    registrarPort: int(c.registrarPort, 1, 65535, 5060),
                    transport: c.transport === 'tls' ? 'tls' : 'udp',
                    srtp: c.srtp === 'on' ? 'on' : 'off',
                    domain,
                    username: String(c.username).trim(),
                    authUsername: String(c.authUsername || '').trim(),
                    password: String(c.password || ''),
                    displayName: String(c.displayName || '').trim(),
                    localAddress: String(c.localAddress || '').trim(),
                    sipPort: int(c.sipPort, 0, 65535, 5062),
                    rtpPortMin,
                    rtpPortMax: int(c.rtpPortMax, rtpPortMin + 1, 65535, rtpPortMin + 19),
                    expires: int(c.expires, 60, 3600, 300),
                    nat: c.nat === 'off' ? 'off' : 'auto',
                    codecs: codecs.length ? codecs : ['PCMA', 'PCMU'],
                    dtmfMode: c.dtmfMode === 'rfc2833' ? 'rfc2833' : 'info',
                    dtmfTones: c.dtmfTones !== false,
                    allowList: String(c.allowList || ''),
                    ringSec: int(c.ringSec, 5, 300, 30),
                    maxCallSec: int(c.maxCallSec, 0, 3600, 120),
                    maxTalkSec: int(c.maxTalkSec, 0, 7200, 900),
                    callsPerHour: int(c.callsPerHour, 0, 1000, 20),
                    busyWaitSec: int(c.busyWaitSec, 0, 3600, 60),
                    startDelayMs: int(c.startDelayMs, 0, 10_000, 600),
                    confirmDelayMs: int(c.confirmDelayMs, 0, 10_000, 0),
                    incomingRules: rulesOf(c.incomingRules),
                    incomingDefault:
                        c.incomingDefault === 'reject' || c.incomingDefault === 'voicemail'
                            ? c.incomingDefault
                            : 'ignore',
                    voicemailRingSec: int(c.voicemailRingSec, 0, 120, 20),
                    contacts: contactsOf(c.contacts),
                    language: this.systemLanguage,
                },
                timers,
                log: this.log,
                audio: { load: m => this.loadAudio(m) },
                version: this.version,
                talk: (call, rule, context) => this.talk(call, rule, timers, context),
                voicemail: (call, rule) => this.voicemail(call, rule, timers),
                mailbox:
                    this.config.voicemailListen === false
                        ? undefined
                        : (call, rule, callBack) => this.scriptMailbox(call, rule, timers, callBack),
                scriptPin: (call, rule) => this.scriptPin(call, rule, timers),
                stt: this.transcriber(),
            });
            this.phone = phone;
            if (c.srtp === 'on' && c.transport !== 'tls') {
                this.log.warn(
                    'The audio is encrypted (SRTP), but SIP is not: its keys travel readable over UDP. Choose the transport TLS.',
                );
            }
            const pin = pinOf(c.agentPin);
            const open = rulesOf(c.incomingRules).filter(r => r.action === 'agent' && (pin === '' || r.pin === false));
            if (open.length) {
                this.log.warn(
                    `Calls of ${open.map(r => r.number).join(', ')} reach the agent without a PIN: a caller number ` +
                        'can be faked. Set the agent PIN on the tab Incoming calls.',
                );
            }
            const closed = rulesOf(c.incomingRules).filter(r => r.action === 'script' && r.pin !== false);
            if (closed.length && pin === '') {
                this.log.warn(
                    `Calls of ${closed.map(r => r.number).join(', ')} do not reach the script: the rule asks for the PIN, ` +
                        'but no agent PIN is set. Set it on the tab Incoming calls, or switch off PIN in the rule.',
                );
            }
            if (pin === null) {
                this.log.error('The agent PIN must have 4 to 12 digits: calls that need it are not let through');
            }
            phone.on('status', (s: StatusEvent) => void this.background(this.onStatus(s)));
            phone.on('call', (call: Call) => void this.background(this.onCall(call)));
            phone.on('incoming', (ev: IncomingEvent) => void this.background(this.onIncoming(ev)));
            phone.on('history', h => void this.background(this.setState('history.lastCalls', JSON.stringify(h), true)));
            await this.subscribeStatesAsync('call.*');
            await this.subscribeStatesAsync('voicemail.*');
            // the recordings of the answering machine are files of the instance
            await this.setForeignObjectNotExistsAsync(this.namespace, {
                type: 'meta',
                common: { name: 'Recordings of the answering machine', type: 'meta.user' },
                native: {},
            });
            if (this.config.voicemailMode === 'agent' && !strangersAgent(c.voicemailAgent, c.agentInstance)) {
                this.log.warn(
                    'The answering machine has no agent of its own and records messages instead: strangers do not get ' +
                        'the agent of the household. Choose a second pi-agent instance without write permissions ' +
                        '(tab Answering machine).',
                );
            }
            if (this.config.notifyRegistration !== false && String(this.config.notifyInstance || '').trim()) {
                this.registration = new RegistrationWatch({
                    timers,
                    afterMs: int(c.notifyRegistrationMin, 1, 1440, 10) * 60_000,
                    lost: (since, error) => this.registrationNotice(since, error),
                    back: () => void this.background(this.notify(phrasesFor(this.systemLanguage).registrationBack)),
                });
                this.registration.set(false); // a start without registration counts too
            }
            await this.startAlarms(phone, timers);
            await this.startPhone(phone, true);
        } catch (e) {
            const message = (e as Error).message;
            this.log.error(`Start failed: ${message}`);
            await this.setState('info.status', 'failed', true);
            await this.setState('info.lastError', message, true);
        } finally {
            this.readyDone();
        }
    }

    /**
     * The table "Alarms": subscribes its states and remembers their values, so that only a change rings.
     */
    private async startAlarms(phone: Phone, timers: Timers): Promise<void> {
        const alarms = alarmsOf(this.config.alarms);
        if (!alarms.length) {
            return;
        }
        for (const a of alarms) {
            for (const to of a.to) {
                const who = phone.resolve(to);
                if ('error' in who) {
                    this.log.warn(`Alarm for ${a.state}: ${who.error}`);
                }
            }
        }
        const watch = new AlarmWatch(alarms, {
            timers,
            log: this.log,
            fire: (alarm, value) => void this.background(this.alarm(alarm, value)),
        });
        this.alarms = watch; // before the first subscription: no change is lost
        for (const id of watch.states) {
            const obj = await this.getForeignObjectAsync(id);
            if (!obj) {
                this.log.warn(`Alarm for ${id}: there is no such state`);
            }
            const name = obj?.common?.name;
            this.alarmNames.set(
                id,
                (typeof name === 'object' ? name[this.systemLanguage as ioBroker.Languages] || name.en : name) || id,
            );
            await this.subscribeForeignStatesAsync(id);
            watch.seed(id, (await this.getForeignStateAsync(id))?.val);
        }
        this.log.info(`Alarms: ${alarms.length}, states watched: ${watch.states.length}`);
    }

    /**
     * An alarm of the table: calls its numbers; when nobody could be reached, the messenger of the settings gets it.
     */
    private async alarm(a: Alarm, value: unknown): Promise<void> {
        const phone = this.phone;
        if (!phone) {
            return; // stopping
        }
        const p = phrasesFor(this.systemLanguage);
        const spoken =
            typeof value === 'boolean'
                ? value
                    ? p.yes
                    : p.no
                : typeof value === 'number'
                  ? value.toLocaleString(this.systemLanguage, { maximumFractionDigits: 2, useGrouping: false })
                  : String((value as string | null | undefined) ?? '');
        const text = fillText(a.text || p.alarmText, { name: this.alarmNames.get(a.state) || a.state, value: spoken });
        // right after a start of the host the phone is not registered yet
        for (let i = 0; i < 60 && !phone.registered && this.phone; i++) {
            await this.delay(1000);
        }
        this.log.info(`Alarm for ${a.state} (value ${String(value)}): calling`);
        // an alarm is not lost because of a long conversation: without priority it waits up to an hour
        const line = { priority: a.priority, waitSec: 3600 };
        if (a.confirm) {
            const language = a.to
                .map(to => phone.resolve(to))
                .map(w => ('error' in w ? '' : w.contact?.language || ''))
                .find(Boolean);
            const words = phrasesFor(language || this.systemLanguage);
            const end = /[.!?…]$/.test(text) ? '' : '.';
            const { say, answers } = confirmation(a.confirmKey, words);
            const res = await phone.ask({
                ...line,
                to: a.to,
                text: `${text}${end} ${say}`,
                answers,
                confirmText: words.alarmConfirmed,
            });
            await this.notifyMissed(text, res);
            return;
        }
        // without a confirmation everybody of the list is told
        for (const to of a.to) {
            const res = await phone.call({ ...line, to, text });
            await this.notifyMissed(text, res);
        }
    }

    /**
     * Tells the messenger of the settings about a message that reached nobody.
     *
     * @param text the message
     * @param res the answer of call or ask; nothing is sent when it was heard
     */
    private async notifyMissed(text: string, res: object): Promise<void> {
        const { error, reason, result } = res as { error?: string; reason?: string; result?: string };
        if (this.config.notifyMissed === false || !this.phone || (!error && (!result || result === 'answered'))) {
            return;
        }
        const p = phrasesFor(this.systemLanguage);
        await this.notify(
            reason === 'NO_ANSWER'
                ? fillError(p.notConfirmed, text, '')
                : fillError(p.notCalled, text, error || result || ''),
        );
    }

    /** The registration is lost for the time of the settings */
    private registrationNotice(since: number, error: string): void {
        const time = new Date(since).toLocaleTimeString(this.systemLanguage, { hour: '2-digit', minute: '2-digit' });
        const text = phrasesFor(this.systemLanguage)
            .registrationLost.replace('{time}', () => time)
            .replace('{error}', () => error || this.phone?.getStatus().status || '?');
        void this.background(this.notify(text));
    }

    /**
     * Sends a text to the messenger of the tab Alarms.
     */
    private async notify(text: string): Promise<void> {
        const instance = String(this.config.notifyInstance || '').trim();
        if (!instance) {
            return;
        }
        const user = String(this.config.notifyUser || '').trim();
        try {
            await this.sendToAsync(
                instance,
                'send',
                { text: text.slice(0, 3500), ...(user ? { user } : {}) },
                { timeout: 60_000 },
            );
            this.log.info(`Notice sent to ${instance}`);
        } catch (e) {
            this.log.warn(`${instance} did not take the notice "${text}": ${(e as Error).message}`);
        }
    }

    /**
     * Enters the SIP port into the used resources registry of js-controller 8 (RTP ports are per call).
     */
    private async registerPort(port: number): Promise<void> {
        const api = this as unknown as UsedResources;
        try {
            if (port > 0 && api.supportsFeature?.('CONTROLLER_USED_RESOURCES') && api.registerUsedResource) {
                await api.registerUsedResource('udpPort', { port });
            }
        } catch (e) {
            this.log.debug(`Used resources: UDP port ${port} not registered: ${(e as Error).message}`);
        }
    }

    /**
     * Speech recognition: by the language of the call when its row of the table "Voices per language" chooses one,
     * else the one of the settings; each with the fallback of the settings.
     */
    private transcriber(): Transcriber {
        const fallback = String(this.config.sttFallback || 'none');
        const withSecond = (first: Transcriber, firstTarget: SttTarget): Transcriber => {
            if (fallback !== 'voice' && fallback !== 'openrouter' && fallback !== 'openai') {
                return first;
            }
            const second = this.sttTarget(fallback);
            if (this.sttName(second) === this.sttName(firstTarget)) {
                return first; // the same recognition twice would only fail twice
            }
            return withFallback(first, this.transcriberOf(second), e =>
                this.log.warn(
                    `Speech recognition of ${this.sttName(firstTarget)} failed, using ${this.sttName(second)}: ${e.message}`,
                ),
            );
        };
        const main = this.sttTarget(this.sttProvider());
        const byDefault = withSecond(this.transcriberOf(main), main);
        const rows = sttRowsOf(this.config.ttsVoices);
        if (!rows.length) {
            return byDefault;
        }
        const routes = new Map<string, Transcriber>();
        const names = new Map<string, string>();
        for (const row of rows) {
            const target = this.sttTarget(row.provider);
            routes.set(row.language, withSecond(this.transcriberOf(target), target));
            names.set(row.language, this.sttName(target));
        }
        return byLanguage(routes, byDefault, (language, routed) =>
            this.log.debug(
                `Speech recognition for "${language || 'no language'}": ${routed ? names.get(language) : this.sttName(main)}`,
            ),
        );
    }

    /**
     * Where one speech recognition goes: the instance, server and model of the settings.
     *
     * @param provider ioBroker.voice, OpenRouter or a server with the OpenAI API
     */
    private sttTarget(provider: SpeechProvider): SttTarget {
        const c = this.config;
        if (provider === 'voice') {
            return { provider, instance: String(c.sttInstance || 'voice.0') };
        }
        if (provider === 'openrouter') {
            return {
                provider,
                model: String(c.sttOpenrouterModel || '').trim() || DEFAULT_STT_MODEL.openrouter,
            };
        }
        return {
            provider,
            url: String(c.sttUrl || '').trim() || OPENAI_URL,
            model: String(c.sttModel || '').trim() || DEFAULT_STT_MODEL.openai,
        };
    }

    /** Name of a speech recognition for the log */
    private sttName(t: SttTarget): string {
        if (t.provider === 'voice') {
            return t.instance || 'voice.0';
        }
        return t.provider === 'openrouter' ? `OpenRouter (${t.model})` : `${t.url} (${t.model})`;
    }

    /**
     * One speech recognition: ioBroker.voice, OpenRouter (key of the tab Audio) or a server with the OpenAI API
     * (the API key of the settings).
     *
     * @param t where it goes
     */
    private transcriberOf(t: SttTarget): Transcriber {
        if (t.provider === 'voice') {
            return voiceTranscriber(
                (i, command, message, opts) => this.sendToAsync(i, command, message as ioBroker.MessagePayload, opts),
                t.instance || 'voice.0',
            );
        }
        if (t.provider === 'openrouter') {
            return {
                transcribe: async (pcm, language) =>
                    httpTranscriber(OPENROUTER_URL, {
                        apiKey: (await this.ttsApiKey('openrouter')) || undefined,
                        model: t.model,
                        headers: { 'X-Title': 'ioBroker.sip-phone' },
                    }).transcribe(pcm, language),
            };
        }
        return httpTranscriber(t.url || OPENAI_URL, {
            apiKey: String(this.config.sttApiKey || '').trim() || undefined,
            model: t.model,
        });
    }

    /** Where speech recognition happens: ioBroker.voice, or a server with the OpenAI audio API */
    private sttProvider(): SpeechProvider {
        const p = String(this.config.sttProvider || '');
        if (p === 'openrouter' || p === 'openai' || p === 'voice') {
            return p;
        }
        // settings of before the choice: a server address meant that server
        return String(this.config.sttUrl || '').trim() ? 'openai' : 'voice';
    }

    /**
     * A call with the agent until one side hangs up: an incoming call, or a call of ask after its agent digit
     * (context: the message the person was called with).
     */
    private async talk(call: Call, rule: IncomingRule, timers: Timers, context?: TalkContext): Promise<void> {
        // a caller of the contacts is known by name (only after the PIN, the number alone can be faked)
        const contact = this.phone?.contactOf(call.number);
        const person = context?.name || contact?.name || '';
        const language = (rule.language || contact?.language || this.systemLanguage || 'en').trim().toLowerCase();
        const textCommand =
            this.config.talkPartner === 'smart-text2command'
                ? String(this.config.textCommandInstance || 'smart-text2command.0')
                : '';
        if (textCommand && !textCommandSpeaks(language)) {
            this.log.warn(
                `Call with ${call.number || 'anonymous'}: ${textCommand} understands only German and English, not "${language}"`,
            );
            await this.sayAndHangUp(call, phrasesFor(language).languageUnsupported, language);
            return;
        }
        // an outgoing call has greeted the person already: the PIN prompt goes without "hello, this is ioBroker"
        const prompt = context ? phrasesFor(language).pinOnly : undefined;
        if (rule.fromScript && rule.pin !== false && pinOf(this.config.agentPin) === '') {
            // a script may hand any caller over: without a PIN anybody could control ioBroker
            this.log.warn(
                `Call with ${call.number || 'anonymous'}: a script handed it to the agent, but no agent PIN is set (tab Incoming calls)`,
            );
            await this.sayAndHangUp(call, phrasesFor(language).noPinSet, language);
            return;
        }
        if (rule.pin !== false && !rule.pinPassed && !(await this.pinPassed(call, language, timers, prompt))) {
            return;
        }
        const agent = String(this.config.agentInstance || 'pi-agent.0');
        const name = person || call.name;
        const who = name ? `${name} (${call.number || 'no number'})` : call.number || 'unknown';
        const instructions = [
            String(this.config.agentInstructions || '').trim() ||
                'You are answering a phone call of a member of the household. The caller hears your answer as ' +
                    'speech: answer in one to three short sentences, without Markdown, lists, emojis or links.',
            // always, also with own instructions: whatever is in the answer is read out on the phone
            'Never say object IDs, state paths, adapter instance names or other technical names: name devices and ' +
                'values the way a person in the house calls them (e.g. "the test lamp", not "0_userdata.0.agent.testLamp").',
            context
                ? context.message
                    ? `ioBroker called ${who} with this message: "${context.message}" and the person now talks to ` +
                      'you about it: they may ask what happened, want details or want something done.'
                    : `ioBroker called ${who} and the person now talks to you.`
                : `Caller: ${who}.`,
            person
                ? `The person is ${person}: address them by name now and then, naturally (e.g. "Good, ${person}, ` +
                  'I have switched it off"), not in every sentence.'
                : '',
        ]
            .filter(Boolean)
            .join(' ');
        const gender = this.voiceRow(language).gender;
        const askAgent = async (
            text: string,
            o: { conversation: string; language: string; requestId: string },
        ): Promise<AgentAnswer> => {
            const res = (await this.sendToAsync(
                agent,
                'ask',
                {
                    text,
                    conversation: o.conversation,
                    language: o.language,
                    instructions: [
                        instructions,
                        genderNote(this.voiceRow(o.language || language).gender, o.language || language),
                    ]
                        .filter(Boolean)
                        .join(' '),
                    requestId: o.requestId,
                },
                { timeout: 120_000 },
            )) as (AgentAnswer & { error?: string }) | null | undefined;
            if (!res || res.error || typeof res.answer !== 'string') {
                throw new Error(res?.error || `no answer of ${agent} (is it running?)`);
            }
            return { answer: res.answer, language: res.language || undefined };
        };
        const ask = textCommand
            ? textCommandAsker(
                  (i, command, message, opts) => this.sendToAsync(i, command, message as ioBroker.MessagePayload, opts),
                  textCommand,
              )
            : askAgent;
        await this.setState('call.heard', '', true);
        await this.setState('call.answer', '', true);
        const greeting =
            String(rule.greeting || '').trim() ||
            (person ? greetingFor(language, person) : phrasesFor(language).greeting);
        // only for callers, and only with a PIN: the messages are private and a caller number can be faked
        const pin = pinOf(this.config.agentPin);
        const mailbox = !context && !!pin && (await this.mailboxUsed());
        let pinTyped = rule.pin !== false;
        const dialogDeps: DialogDeps = {
            timers,
            log: this.log,
            speak: (text, lang) => this.loadAudio({ text, language: lang }),
            stt: this.transcriber(),
            ask,
            onTurn: t => {
                void this.background(this.setState('call.heard', t.heard, true));
                if (t.answer !== undefined) {
                    void this.background(this.setState('call.answer', t.answer, true));
                }
            },
        };
        for (let round = 0; call.state === 'connected'; round++) {
            const offer = mailbox && round === 0 ? mailboxOffer(await this.unreadMessages(), language) : '';
            const end = await runDialog(call, dialogDeps, {
                language,
                greeting: [greeting, offer].filter(Boolean).join(' '),
                leaveKey: mailbox ? MAILBOX_KEY : undefined,
                skipKey: mailbox ? AGENT_KEY : undefined,
                requestPrefix: round ? `${call.id}-${round}` : undefined,
                // the gender of the voice is part of the key: the earlier answers in the other gender would keep the
                // agent in that gender, so a new gender starts a conversation of its own
                conversation: `phone:${call.number || 'anonymous'}${gender ? `-${gender}` : ''}`,
                endSilenceMs: int(this.config.endSilenceMs, 300, 3000, 700),
                idleHangupSec: int(this.config.idleHangupSec, 5, 300, 20),
            });
            if (end !== 'left') {
                return;
            }
            // a rule without PIN lets the caller talk to the agent, not listen to the messages
            if (!pinTyped && !(await this.pinPassed(call, language, timers, phrasesFor(language).pinOnly))) {
                return;
            }
            pinTyped = true;
            if ((await this.mailbox(call, language, timers)) !== 'agent') {
                return;
            }
        }
    }

    /** Is there an answering machine to listen to: a rule uses it, or messages are left */
    private async mailboxUsed(): Promise<boolean> {
        if (this.config.voicemailListen === false) {
            return false;
        }
        return (
            this.config.incomingDefault === 'voicemail' ||
            rulesOf(this.config.incomingRules).some(r => r.action === 'voicemail') ||
            messagesOf((await this.getStateAsync('voicemail.messages'))?.val).length > 0
        );
    }

    private async unreadMessages(): Promise<number> {
        return messagesOf((await this.getStateAsync('voicemail.messages'))?.val).filter(m => m.unread).length;
    }

    /**
     * A script lets the caller listen to the answering machine: with the PIN unless switched off, the star key
     * leads back to the script.
     */
    private async scriptMailbox(
        call: Call,
        rule: IncomingRule,
        timers: Timers,
        callBack: MailboxCallBack | null,
    ): Promise<MailboxResult> {
        const contact = this.phone?.contactOf(call.number);
        const language = (rule.language || contact?.language || this.systemLanguage || 'en').trim().toLowerCase();
        if (rule.pin !== false && !rule.pinPassed) {
            if (pinOf(this.config.agentPin) === '') {
                // the messages are private: without a PIN anybody who calls could hear them
                this.log.warn(
                    `Call with ${call.number || 'anonymous'}: a script wants to play the answering machine with the PIN, but no agent PIN is set (tab Incoming calls)`,
                );
                try {
                    const pcm = await this.loadAudio({ text: phrasesFor(language).noPinMailbox, language });
                    if (call.state === 'connected') {
                        await call.rtp?.play(concat(pcm, silence(200)));
                    }
                } catch (e) {
                    this.log.debug(`Call with ${call.number}: ${(e as Error).message}`);
                }
                return 'noPin';
            }
            if (!(await this.pinPassed(call, language, timers, phrasesFor(language).pinOnly))) {
                return 'ended';
            }
        }
        return (await this.mailbox(call, language, timers, true, callBack)) === 'back' ? 'back' : 'ended';
    }

    /**
     * A call for the scripts: named in call.incoming. When the rule chose a script that is missing or stopped, the
     * default action applies at once instead of after the wait.
     */
    private async onIncoming(ev: IncomingEvent): Promise<void> {
        if (ev.script) {
            const obj = await this.getForeignObjectAsync(ev.script).catch(() => null);
            const problem = !obj || obj.type !== 'script' ? 'does not exist' : !obj.common?.enabled ? 'is stopped' : '';
            if (problem) {
                this.log.warn(
                    `Call from ${ev.number || 'anonymous'}: the script ${ev.script} of the rule ${problem}, default action instead`,
                );
                this.phone?.noScript(ev.id);
                return;
            }
        }
        await this.setState('call.incoming', JSON.stringify({ ...ev, adapter: this.namespace }), true);
    }

    /** The caller listens to the messages of the answering machine. */
    private mailbox(
        call: Call,
        language: string,
        timers: Timers,
        back = false,
        callBack: MailboxCallBack | null = null,
    ): Promise<'agent' | 'ended' | 'back'> {
        this.log.info(`Call with ${call.number || 'anonymous'}: listens to the answering machine`);
        return runMailbox(
            call,
            {
                timers,
                log: this.log,
                speak: (text, lang) => this.loadAudio({ text, language: lang }),
                load: m => this.loadAudio({ file: `iobfile://${this.namespace}/${m.file}` }),
                list: async () => messagesOf((await this.getStateAsync('voicemail.messages'))?.val),
                heard: id =>
                    this.changeMessages(list => ({
                        list: list.map(x => (x.id === id ? { ...x, unread: false } : x)),
                        removed: [],
                    })),
                remove: id => this.changeMessages(list => removeMessages(list, id)),
                canCall: callBack ? number => callBack.canCall(number) : undefined,
                callBack: callBack ? number => callBack.call(number) : undefined,
            },
            { language, back },
        );
    }

    /** Says one sentence and ends the call. */
    private async sayAndHangUp(call: Call, text: string, language: string): Promise<void> {
        await this.delay(300); // the handset comes to the ear
        try {
            const pcm = await this.loadAudio({ text, language });
            if (call.state === 'connected') {
                await call.rtp?.play(concat(pcm, silence(200)));
            }
        } catch (e) {
            this.log.debug(`Call with ${call.number}: ${(e as Error).message}`);
        }
        await call.hangup();
    }

    /**
     * The answering machine of an answered call: greeting, beep and the recording, or a conversation with an agent
     * that takes the message. Storing, transcribing and sending it on happen afterwards, while the phone is free.
     */
    private async voicemail(call: Call, rule: IncomingRule, timers: Timers): Promise<void> {
        const contact = this.phone?.contactOf(call.number);
        const language = (rule.language || contact?.language || this.systemLanguage || 'en').trim().toLowerCase();
        const phrases = phrasesFor(language);
        const base = {
            time: call.startedAt,
            number: call.number,
            name: contact?.name || call.name,
            language,
        };
        const agent =
            this.config.voicemailMode === 'agent'
                ? strangersAgent(this.config.voicemailAgent, this.config.agentInstance)
                : '';
        if (agent) {
            const conversation = `voicemail:${call.number || 'anonymous'}:${call.id}`;
            const instructions = voicemailInstructions(language);
            const lines: string[] = [];
            const capture = captureAudio(call, int(this.config.maxTalkSec, 0, 7200, 900) || 900);
            await runDialog(
                call,
                {
                    timers,
                    log: this.log,
                    speak: (text, lang) => this.loadAudio({ text, language: lang }),
                    stt: this.transcriber(),
                    ask: (text, o) => this.askAgent(agent, text, o, instructions),
                    onTurn: t => {
                        if (t.answer === undefined) {
                            lines.push(`🗣 ${t.heard}`);
                        } else if (t.answer) {
                            lines.push(`🤖 ${t.answer}`);
                        }
                    },
                },
                {
                    language,
                    greeting:
                        String(rule.greeting || '').trim() ||
                        String(this.config.voicemailGreeting || '').trim() ||
                        phrases.voicemailAgentGreeting,
                    conversation,
                    endSilenceMs: int(this.config.endSilenceMs, 300, 3000, 700),
                    idleHangupSec: int(this.config.idleHangupSec, 5, 300, 20),
                    allowHangup: true,
                    // a stranger answers "Max Müller" in half a second, often quietly on a mobile phone
                    minLevel: MIN_LEVEL,
                },
            );
            const pcm = capture.stop();
            if (!lines.some(l => l.startsWith('🗣'))) {
                // the caller spoke, but no phrase reached the agent: keep it as a recording
                const speechMs = speechMsOf(pcm);
                if (speechMs < MIN_SPEECH_MS) {
                    this.log.info(`Answering machine: ${call.number || 'anonymous'} left no message`);
                    return;
                }
                this.log.warn(
                    `Answering machine: ${call.number || 'anonymous'} spoke (${speechMs} ms) but the agent heard ` +
                        'nothing: kept as recording',
                );
                void this.background(this.storeMessage({ ...base, mode: 'record', pcm, text: '' }));
                return;
            }
            void this.background(
                this.storeMessage({
                    ...base,
                    mode: 'agent',
                    pcm,
                    text: lines.join('\n'),
                    summarize: () =>
                        this.askAgent(
                            agent,
                            'The call has ended. Write the message for the household: who called, what it is about, ' +
                                'and the number to call back if one was given. One to three short sentences, no ' +
                                'Markdown, no greeting. Do not use any tools.',
                            { conversation, language, requestId: `${call.id}-summary` },
                            instructions,
                        ).then(a => a.answer.replace(/\[\[[A-Z]+\]\]/g, '').trim()),
                }),
            );
            return;
        }
        await this.delay(300); // the handset comes to the ear
        let greeting: Int16Array = new Int16Array(0);
        const text = String(rule.greeting || '').trim();
        let file = String(this.config.voicemailGreetingFile || '').trim();
        if (file && !/^(https?|iobfile|data):/i.test(file) && /^[^/]+\/.+/.test(file)) {
            file = `iobfile://${file}`; // 0_userdata.0/greeting.mp3 as in the files of admin
        }
        try {
            greeting =
                !text && file
                    ? await this.loadAudio({ file })
                    : await this.loadAudio({
                          text: text || String(this.config.voicemailGreeting || '').trim() || phrases.voicemailGreeting,
                          language,
                      });
        } catch (e) {
            this.log.warn(`Answering machine: greeting not available (${(e as Error).message}), only the beep`);
        }
        if (call.state !== 'connected') {
            return;
        }
        await call.rtp?.play(concat(greeting, beep()));
        const rec = await recordMessage(call, {
            timers,
            maxSec: int(this.config.voicemailMaxSec, 10, 600, 120),
            silenceSec: int(this.config.voicemailSilenceSec, 2, 60, 8),
        });
        if (call.state === 'connected') {
            try {
                await call.rtp?.play(
                    concat(await this.loadAudio({ text: phrases.voicemailThanks, language }), silence(200)),
                );
            } catch {
                // hung up meanwhile, or no speech
            }
            await call.hangup();
        }
        if (rec.speechMs < MIN_SPEECH_MS) {
            this.log.info(`Answering machine: ${call.number || 'anonymous'} left no message`);
            return;
        }
        void this.background(this.storeMessage({ ...base, mode: 'record', pcm: rec.pcm, text: '' }));
    }

    /**
     * Asks an agent instance (pi-agent) one question of a conversation.
     */
    private async askAgent(
        agent: string,
        text: string,
        o: { conversation: string; language: string; requestId: string },
        instructions: string,
    ): Promise<AgentAnswer> {
        const res = (await this.sendToAsync(
            agent,
            'ask',
            { text, conversation: o.conversation, language: o.language, instructions, requestId: o.requestId },
            { timeout: 120_000 },
        )) as (AgentAnswer & { error?: string }) | null | undefined;
        if (!res || res.error || typeof res.answer !== 'string') {
            throw new Error(res?.error || `no answer of ${agent} (is it running?)`);
        }
        return { answer: res.answer, language: res.language || undefined };
    }

    /**
     * Stores a message of the answering machine: the WAV file, the text (speech recognition, or the conversation and
     * the summary of the agent), the list in voicemail.messages, and the notice to the messenger.
     */
    private async storeMessage(m: {
        time: number;
        number: string;
        name: string;
        language: string;
        mode: 'record' | 'agent';
        pcm: Int16Array;
        text: string;
        summarize?: () => Promise<string>;
    }): Promise<void> {
        const message: VoicemailMessage = {
            id: `${m.time}`,
            time: m.time,
            number: m.number,
            name: m.name,
            seconds: Math.round(m.pcm.length / RATE),
            text: m.text,
            summary: '',
            file: messageFile(m.time, m.number),
            mode: m.mode,
            unread: true,
        };
        await this.writeFileAsync(this.namespace, message.file, toWav(m.pcm));
        // in the list before the slow part: a restart during the recognition loses the text, not the message
        await this.changeMessages(list => addMessage(list, message, int(this.config.voicemailKeep, 1, 500, 50)));
        let text = m.text;
        if (m.mode === 'record' && this.config.voicemailTranscribe !== false) {
            try {
                text = await this.transcriber().transcribe(m.pcm, m.language);
            } catch (e) {
                this.log.warn(`Answering machine: ${(e as Error).message}`);
            }
        }
        let summary = '';
        if (m.summarize) {
            try {
                summary = await m.summarize();
            } catch (e) {
                this.log.warn(`Answering machine: no summary of the agent (${(e as Error).message})`);
            }
        }
        message.text = text;
        message.summary = summary;
        await this.changeMessages(list => ({ list: updateMessage(list, message.id, { text, summary }), removed: [] }));
        const notice = this.voicemailNotice(message);
        await this.setState('voicemail.last', [notice, summary || text].filter(Boolean).join('\n'), true);
        this.log.info(`Answering machine: ${notice}`);
        await this.notifyVoicemail(message, notice, m.pcm);
    }

    /** "New message on the answering machine from Max (0170…) (12 s)" in the language of the system */
    private voicemailNotice(m: VoicemailMessage): string {
        const p = phrasesFor(this.systemLanguage);
        const who = m.name ? `${m.name} (${m.number || p.unknownCaller})` : m.number || p.unknownCaller;
        return p.voicemailNotice.replace('{who}', who).replace('{seconds}', String(m.seconds));
    }

    /**
     * Changes the list of messages (one change after the other) and its states; deletes the files of the messages
     * that left it.
     */
    private changeMessages(
        change: (list: VoicemailMessage[]) => { list: VoicemailMessage[]; removed: VoicemailMessage[] },
    ): Promise<void> {
        const run = async (): Promise<void> => {
            const state = await this.getStateAsync('voicemail.messages');
            const { list, removed } = change(messagesOf(state?.val));
            await this.setState('voicemail.messages', JSON.stringify(list), true);
            await this.setState('voicemail.unread', list.filter(x => x.unread).length, true);
            for (const r of removed) {
                await this.delFileAsync(this.namespace, r.file).catch((e: Error) =>
                    this.log.debug(`Answering machine: ${r.file} not deleted: ${e.message}`),
                );
            }
        };
        const next = this.voicemailChain.then(run, run);
        this.voicemailChain = next.catch(() => undefined);
        return next;
    }

    /** voicemail.markRead (all messages) and voicemail.delete (one id or "all") */
    private async voicemailCommand(key: string, val: ioBroker.StateValue): Promise<void> {
        if (key === 'voicemail.markRead') {
            await this.changeMessages(list => ({ list: list.map(x => ({ ...x, unread: false })), removed: [] }));
            return;
        }
        await this.changeMessages(list => removeMessages(list, String(val ?? '')));
        await this.setState(key, '', true);
    }

    /**
     * Sends the notice, the text and the recording (MP3, or WAV without ffmpeg) to the messenger of the settings.
     */
    private async notifyVoicemail(m: VoicemailMessage, notice: string, pcm: Int16Array): Promise<void> {
        const instance = String(this.config.voicemailNotify || '').trim();
        if (!instance) {
            return;
        }
        const user = String(this.config.voicemailNotifyUser || '').trim();
        const extra = user ? { user } : {};
        const body = [notice, m.summary, m.text].filter(Boolean).join('\n\n').slice(0, 3500);
        const send = (msg: Record<string, unknown>): Promise<unknown> =>
            this.sendToAsync(instance, 'send', { ...msg, ...extra } as ioBroker.MessagePayload, { timeout: 60_000 });
        const withAudio = this.config.voicemailNotifyAudio !== false && pcm.length > 0;
        try {
            if (!withAudio || body.length > 1000) {
                await send({ text: body });
            }
            if (!withAudio) {
                return;
            }
            const ffmpeg = String(this.config.ffmpegPath || '').trim() || ffmpegStatic || 'ffmpeg';
            let data: Buffer;
            let ext = 'mp3';
            try {
                data = await encodeMp3WithFfmpeg(pcm, ffmpeg);
            } catch (e) {
                this.log.debug(`Answering machine: no MP3 (${(e as Error).message}), sending the WAV`);
                data = toWav(pcm);
                ext = 'wav';
            }
            // the messenger reads the file from the disk of this host
            const dir = join(utils.getAbsoluteInstanceDataDir(this), 'voicemail');
            await mkdir(dir, { recursive: true });
            const path = join(dir, `${m.file.replace(/^voicemail\//, '').replace(/\.wav$/, '')}.${ext}`);
            await writeFile(path, data);
            try {
                await send({ text: path, type: 'audio', caption: body.length > 1000 ? notice : body });
            } finally {
                this.setTimeout(() => void unlink(path).catch(() => undefined), 60_000);
            }
        } catch (e) {
            this.log.warn(`Answering machine: ${instance} did not take the message (${(e as Error).message})`);
        }
    }

    /**
     * The PIN of the settings before the agent; true when it was typed or none is set. The caller number can be
     * faked, so the PIN is what lets a caller talk to the agent.
     */
    private async pinPassed(call: Call, language: string, timers: Timers, prompt?: string): Promise<boolean> {
        const pin = pinOf(this.config.agentPin);
        if (pin === '') {
            return true;
        }
        const phrases = phrasesFor(language);
        const say = async (text: string): Promise<void> => {
            if (call.state === 'connected') {
                await call.rtp?.play(concat(await this.loadAudio({ text, language }), silence(200)));
            }
        };
        const bye = async (text: string): Promise<false> => {
            try {
                await say(text);
            } catch {
                // hung up meanwhile
            }
            await call.hangup();
            return false;
        };
        const who = call.number || 'anonymous';
        if (pin === null) {
            this.log.error('The agent PIN must have 4 to 12 digits: the call is not let through');
            return bye(phrases.failed);
        }
        const locked = this.pinGuard.locked(call.number);
        if (locked) {
            this.log.warn(
                locked === 'all'
                    ? `Call of ${who} not let through: more than ${LOCK_TOTAL} wrong PINs in the last hour`
                    : `Call of ${who} not let through: ${LOCK_PER_NUMBER} wrong PINs of this number in the last hour`,
            );
            await call.hangup();
            return false;
        }
        // digits of the PIN stay out of call.dtmf from now on, also those typed before the prompt starts
        call.secretDigits = true;
        await this.delay(300); // the handset comes to the ear
        const result = await askPin(
            call,
            { timers, say },
            {
                pin,
                prompt: prompt || phrases.pinPrompt,
                wrong: phrases.pinWrong,
                onWrong: () => {
                    this.pinGuard.failed(call.number);
                    this.log.warn(`Wrong PIN from ${who}`);
                },
            },
        );
        if (result === 'ok') {
            this.log.info(`PIN of ${who} accepted`);
            return true;
        }
        // a call that did not pass keeps its digits secret until it ends: a late try is a PIN too
        call.secretDigits = true;
        if (result === 'wrong') {
            this.log.warn(`Call of ${who}: the PIN was wrong ${PIN_TRIES} times, hanging up`);
            return bye(phrases.pinLocked);
        }
        return false;
    }

    /** The PIN of a rule with a script; without a PIN in the settings nobody passes, as the rule asks for one */
    private async scriptPin(call: Call, rule: IncomingRule, timers: Timers): Promise<boolean> {
        const contact = this.phone?.contactOf(call.number);
        const language = (rule.language || contact?.language || this.systemLanguage || 'en').trim().toLowerCase();
        if (pinOf(this.config.agentPin) === '') {
            this.log.warn(
                `Call of ${call.number || 'anonymous'} not handed to the script: the rule asks for the PIN, but no agent PIN is set (tab Incoming calls)`,
            );
            await this.sayAndHangUp(call, phrasesFor(language).noPinSet, language);
            return false;
        }
        return this.pinPassed(call, language, timers);
    }

    /** The row of a language in the table "Voices per language" */
    private voiceRow(language?: string): { voice: string; model: string; gender: string; fallbackVoice: string } {
        const lang = String(language || '').toLowerCase();
        const table = Array.isArray(this.config.ttsVoices)
            ? (this.config.ttsVoices as Array<{
                  language?: string;
                  voice?: string;
                  model?: string;
                  gender?: string;
                  fallbackVoice?: string;
              }>)
            : [];
        const row = lang
            ? table.find(
                  r =>
                      String(r.language || '')
                          .trim()
                          .toLowerCase() === lang,
              )
            : undefined;
        return {
            voice: String(row?.voice || '').trim(),
            model: String(row?.model || '').trim(),
            gender: String(row?.gender || '').trim(),
            fallbackVoice: String(row?.fallbackVoice || '').trim(),
        };
    }

    /** Where speech comes from: ioBroker.voice, ioBroker.sayit, or a server with the OpenAI audio API */
    private speechProvider(): SpeechProvider | 'sayit' {
        const p = String(this.config.ttsProvider || 'voice');
        return p === 'openrouter' || p === 'openai' || p === 'sayit' ? p : 'voice';
    }

    /**
     * Speech or a file, as 16 kHz samples.
     */
    private loadAudio(m: AudioRequest): Promise<Int16Array> {
        const host: MediaHost = {
            sendTo: (instance, command, message, opts) =>
                this.sendToAsync(instance, command, message as ioBroker.MessagePayload, opts),
            readFile: async (id, file) => {
                const r = await this.readFileAsync(id, file);
                if (r?.file == null) {
                    throw new Error(`${id}/${file} not found`);
                }
                return r.file;
            },
        };
        const gainDb = Number(this.config.gainDb) || 0;
        // only for MP3, OGG …: the ffmpeg of the settings, else the one that comes with the adapter (ffmpeg-static)
        const ffmpeg = String(this.config.ffmpegPath || '').trim() || ffmpegStatic || 'ffmpeg';
        if (m.file) {
            return loadFile(host, { file: m.file, gainDb, ffmpeg });
        }
        const row = this.voiceRow(m.language);
        const local = {
            instance: String(this.config.ttsInstance || 'voice.0'),
            // with a speech server the voice.0 voice of the language is the fallback voice of its row
            voice:
                (this.speechProvider() === 'voice' ? m.voice || row.voice : row.fallbackVoice) ||
                String(this.config.ttsVoice || '') ||
                undefined,
            text: String(m.text || ''),
            gainDb,
        };
        const viaVoice = (): Promise<Int16Array> => this.tts.get(local, () => synthesize(host, { ...local, ffmpeg }));
        const provider = this.speechProvider();
        if (provider === 'voice') {
            return viaVoice();
        }
        if (provider === 'sayit') {
            const sayit = {
                instance: String(this.config.ttsSayitInstance || 'sayit.0'),
                // a voice of sayit is one of its engines ("de", "de-DE_AP_Female_Vicki" …)
                voice: m.voice || row.voice || String(this.config.ttsSayitVoice || '').trim() || undefined,
                // without one: the voice of its settings if it speaks the language, else a voice of the language
                language: String(m.language || this.systemLanguage || '').toLowerCase() || undefined,
                text: local.text,
                gainDb,
            };
            return this.tts
                .get(sayit, () => synthesize(host, { ...sayit, ffmpeg }))
                .catch((e: unknown) => this.speechFallback('sayit', e, viaVoice));
        }
        const server: ServerTts = {
            provider,
            url: String(this.config.ttsUrl || ''),
            model: row.model || String(this.config.ttsModel || '').trim() || DEFAULT_MODEL[provider],
            // a row without a voice but with its own model takes the first voice of that model
            voice: m.voice || row.voice || (row.model ? '' : String(this.config.ttsServerVoice || '').trim()),
        };
        const language = String(m.language || this.systemLanguage || '').toLowerCase();
        const key = {
            instance: `${provider}:${server.model}:${language}`,
            voice: server.voice,
            text: local.text,
            gainDb,
        };
        return this.tts
            .get(key, async () => {
                const apiKey = await this.ttsApiKey(provider);
                return serverSynthesize(
                    {
                        ...server,
                        apiKey: apiKey || undefined,
                        // somebody may be on the line: with a fallback a server that hangs is given up sooner
                        timeoutMs:
                            String(this.config.ttsFallback || 'voice') === 'none'
                                ? 30_000
                                : Math.min(30_000, 10_000 + local.text.length * 30),
                    },
                    { text: local.text, language, gainDb, ffmpeg },
                );
            })
            .catch((e: unknown) => this.speechFallback(provider, e, viaVoice));
    }

    /**
     * When the speech output fails: the ioBroker.voice instance speaks, unless the fallback is switched off.
     *
     * @param provider the speech output that failed
     * @param e its error
     * @param viaVoice speech of the ioBroker.voice instance
     */
    private speechFallback(provider: string, e: unknown, viaVoice: () => Promise<Int16Array>): Promise<Int16Array> {
        if (String(this.config.ttsFallback || 'voice') === 'none') {
            throw e;
        }
        this.log.warn(
            `Speech of ${provider} failed, using ${String(this.config.ttsInstance || 'voice.0')}: ${(e as Error).message}`,
        );
        return viaVoice();
    }

    /**
     * The key of the speech server: stored in the adapter, a credential of the central store of admin, or the
     * credential of the system-wide AI settings of admin.
     *
     * @param provider the provider of the speech output
     */
    private ttsApiKey(provider: string, c: Record<string, unknown> = this.config): Promise<string> {
        return resolveApiKey(
            {
                getForeignObjectAsync: async id => await this.getForeignObjectAsync(id),
                getCredential: id => getCredentials(this, id),
            },
            {
                source: keySourceOf(c.ttsKeySource),
                apiKey: typeof c.ttsApiKey === 'string' ? c.ttsApiKey : '',
                credentialId: typeof c.ttsCredentialId === 'string' ? c.ttsCredentialId : '',
                provider,
            },
        );
    }

    /**
     * The button "Test speech output" of the settings: synthesizes a short text with the values of the form (also
     * before they are saved) and tells whether the server and its key work. Admin only, not in the help.
     *
     * @param c the form values (ttsProvider, ttsUrl, ttsModel, ttsServerVoice, ttsKeySource, ttsApiKey, ttsCredentialId)
     */
    private async testSpeech(c: Record<string, unknown>): Promise<{ result?: string; error?: string }> {
        const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
        const provider = str(c.ttsProvider);
        const language = this.systemLanguage || 'en';
        const text = phrasesFor(language).greeting;
        const started = Date.now();
        try {
            let pcm: Int16Array;
            let what: string;
            if (provider === 'openrouter' || provider === 'openai') {
                const model = str(c.ttsModel) || DEFAULT_MODEL[provider];
                // a stored key (central store, system AI settings) goes only to the saved server address, never to
                // an address that came with the message
                if (
                    provider === 'openai' &&
                    keySourceOf(c.ttsKeySource) !== 'adapter' &&
                    str(c.ttsUrl) !== String(this.config.ttsUrl || '').trim()
                ) {
                    return { error: 'Save the server address first: a stored key is sent only to the saved address' };
                }
                const apiKey = await this.ttsApiKey(provider, c);
                pcm = await serverSynthesize(
                    { provider, url: str(c.ttsUrl), apiKey: apiKey || undefined, model, voice: str(c.ttsServerVoice) },
                    { text, language, ffmpeg: String(this.config.ffmpegPath || '').trim() || ffmpegStatic || 'ffmpeg' },
                );
                what = `${provider === 'openrouter' ? 'OpenRouter' : str(c.ttsUrl) || 'OpenAI'}, ${model}`;
            } else if (provider === 'sayit') {
                const instance = str(c.ttsSayitInstance) || 'sayit.0';
                const voice = str(c.ttsSayitVoice);
                pcm = await synthesize(
                    {
                        sendTo: (i, command, message, opts) =>
                            this.sendToAsync(i, command, message as ioBroker.MessagePayload, opts),
                        readFile: () => Promise.reject(new Error('not needed')),
                    },
                    {
                        instance,
                        voice: voice || undefined,
                        language,
                        text,
                        ffmpeg: String(this.config.ffmpegPath || '').trim() || ffmpegStatic || 'ffmpeg',
                    },
                );
                what = voice ? `${instance}, ${voice}` : instance;
            } else {
                const instance = str(c.ttsInstance) || String(this.config.ttsInstance || 'voice.0');
                pcm = await synthesize(
                    {
                        sendTo: (i, command, message, opts) =>
                            this.sendToAsync(i, command, message as ioBroker.MessagePayload, opts),
                        readFile: () => Promise.reject(new Error('not needed')),
                    },
                    { instance, voice: str(c.ttsVoice) || undefined, text },
                );
                what = instance;
            }
            const seconds = (pcm.length / RATE).toFixed(1);
            const took = ((Date.now() - started) / 1000).toFixed(1);
            return { result: `OK: ${what} spoke ${seconds} s of speech in ${took} s` };
        } catch (e) {
            return { error: (e as Error).message };
        }
    }

    /**
     * Models and voices for the settings (admin only, not for agents: not in the help).
     *
     * @param command getTtsModels or getVoices
     * @param m provider, model, language
     */
    private async settingsList(
        command: string,
        m: Record<string, unknown>,
    ): Promise<Array<{ value: string; label: string }>> {
        const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
        const provider = str(m.provider) || 'voice';
        const language = str(m.language).toLowerCase();
        if (command === 'getSttModels') {
            if (provider === 'openai') {
                const ids = await serverSttModels(str(m.url) || OPENAI_URL, str(m.apiKey) || undefined);
                return ids.map(id => ({ value: id, label: id }));
            }
            if (provider !== 'openrouter') {
                return [];
            }
            return (await openRouterModels(fetch, 'transcription')).map(x => ({ value: x.id, label: x.name }));
        }
        if (command === 'getTtsModels') {
            if (provider !== 'openrouter') {
                return [];
            }
            return (await openRouterModels()).map(x => ({ value: x.id, label: x.name }));
        }
        if (provider === 'openrouter') {
            const model = str(m.model) || DEFAULT_MODEL.openrouter;
            const voices = (await openRouterModels()).find(x => x.id === model)?.voices || [];
            return voicesForLanguage(voices, language).map(v => ({ value: v, label: v }));
        }
        if (provider === 'sayit') {
            return this.sayitVoices();
        }
        if (provider === 'openai') {
            return ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'].map(
                v => ({ value: v, label: v }),
            );
        }
        const instance = str(m.instance) || String(this.config.ttsInstance || 'voice.0');
        const res = (await this.sendToAsync(instance, 'piperVoices', {}, { timeout: 10_000 })) as unknown;
        const list = Array.isArray(res)
            ? res
            : Array.isArray((res as { voices?: unknown })?.voices)
              ? (res as { voices: unknown[] }).voices
              : [];
        return list
            .map(v => v as { value?: unknown; label?: unknown; language?: unknown })
            .filter(v => typeof v.value === 'string')
            .filter(
                v =>
                    !language ||
                    typeof v.language !== 'string' ||
                    !v.language ||
                    v.language.toLowerCase().startsWith(language),
            )
            .map(v => ({
                value: v.value as string,
                label: typeof v.label === 'string' ? v.label : (v.value as string),
            }));
    }

    /**
     * The voices (engines) of ioBroker.sayit: read from the language list of its settings, so that a new engine of
     * sayit shows up without a change here. Engines that need a key work only when the key is set in sayit.
     */
    private async sayitVoices(): Promise<Array<{ value: string; label: string }>> {
        try {
            const r = await this.readFileAsync('sayit.admin', 'jsonConfig.json');
            const options = findSelectOptions(JSON.parse(String(r?.file ?? '')), 'engine');
            const seen = new Set<string>();
            return options.filter(o => !seen.has(o.value) && seen.add(o.value));
        } catch (e) {
            this.log.debug(`Cannot read the voices of sayit: ${(e as Error).message}`);
            return [];
        }
    }

    private async onStatus(s: StatusEvent): Promise<void> {
        if (this.phone) {
            this.registration?.set(s.registered, s.error);
        }
        // status first: whoever sees info.connection change finds the matching status
        await this.setState('info.status', s.status, true);
        await this.setState('info.lastError', s.error || '', true);
        await this.setState('info.connection', s.registered, true);
    }

    private async onCall(call: Call): Promise<void> {
        if (!this.phone) {
            return; // stopping
        }
        this.clearTimeout(this.idleTimer);
        await this.setState('call.state', call.state, true);
        await this.setState('call.direction', call.direction, true);
        await this.setState('call.number', call.number, true);
        await this.setState('call.name', call.name, true);
        await this.setState('call.id', call.id, true);
        await this.setState('call.startedAt', call.startedAt, true);
        await this.setState('call.dtmf', call.dtmf, true);
        await this.setState('call.duration', call.seconds, true);
        if (call.state === 'dialing' || (call.state === 'ringing' && call.direction === 'in')) {
            await this.setState('call.result', '', true);
        }
        if (call.state === 'connected' && !this.durationTimer) {
            this.durationTimer = this.setInterval(() => {
                if (this.phone?.current) {
                    void this.background(this.setState('call.duration', this.phone.current.seconds, true));
                }
            }, 1000);
        }
        if (call.state === 'ended') {
            this.clearInterval(this.durationTimer);
            this.durationTimer = undefined;
            await this.setState('call.result', call.result, true);
            this.idleTimer = this.setTimeout(() => {
                this.idleTimer = undefined;
                if (!this.phone?.current) {
                    void this.background(this.setState('call.state', 'idle', true));
                }
            }, 5000);
        }
    }

    /**
     * Commands written to the states call.*.
     */
    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (state) {
            this.alarms?.update(id, state.val);
        }
        if (!state || state.ack || !id.startsWith(`${this.namespace}.`)) {
            return;
        }
        const key = id.slice(this.namespace.length + 1);
        if (key === 'voicemail.markRead' || key === 'voicemail.delete') {
            await this.voicemailCommand(key, state.val);
            return;
        }
        if (!this.phone) {
            return;
        }
        const val = state.val;
        if (key === 'call.hangup') {
            await this.setState(key, false, true);
            this.report(key, await this.phone.hangup());
            return;
        }
        if (val === null || val === undefined || val === '') {
            return;
        }
        await this.setState(key, val, true);
        const text = String(val);
        if (key === 'call.dial') {
            const extra = this.pending.until > Date.now() ? this.pending : { text: '', file: '' };
            this.pending = { text: '', file: '', until: 0 };
            const m: CallRequest = {
                to: cleanNumber(text),
                ...(extra.file ? { file: extra.file } : extra.text ? { text: extra.text } : {}),
            };
            this.report(key, await this.phone.call(m));
        } else if (key === 'call.say' || key === 'call.play') {
            const m: AudioRequest = key === 'call.say' ? { text } : { file: text };
            if (this.phone.current?.state === 'connected') {
                this.report(key, await this.phone.say(m));
            } else {
                // remembered for the next call.dial within a minute
                this.pending = { text: m.text || '', file: m.file || '', until: Date.now() + 60_000 };
            }
        } else if (key === 'call.sendDtmf') {
            this.report(key, await this.phone.sendDtmf({ digits: text }));
        }
    }

    private report(key: string, res: { error?: string } | object): void {
        if ('error' in res && res.error) {
            this.log.warn(`${key}: ${res.error}`);
        }
    }

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }
        const answer = (res: object): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res, obj.callback);
            }
        };
        // checked field by field in the phone: numbers are cleaned, unknown fields ignored
        const m = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, unknown>;
        if (
            ['call', 'ask', 'route'].includes(obj.command) &&
            keepPinForAgent(m, obj.from, String(this.config.agentInstance || 'pi-agent.0'))
        ) {
            this.log.warn(`${obj.from} asked for ${obj.command} without the agent PIN: the PIN is asked anyway`);
        }
        if (
            m.waitSec === undefined &&
            obj.from === `system.adapter.${String(this.config.agentInstance || 'pi-agent.0')}`
        ) {
            m.waitSec = 0; // the agent says that the line is busy instead of being silent for a minute
        }
        if (obj.command === 'help') {
            answer(helpAnswer());
            return;
        }
        if (obj.command === 'testSpeech') {
            // a button of the settings: only admin may use it, it can read stored keys
            answer(
                String(obj.from || '').startsWith('system.adapter.admin.')
                    ? await this.testSpeech(m)
                    : { error: 'testSpeech is a button of the settings in admin' },
            );
            return;
        }
        if (obj.command === 'getTtsModels' || obj.command === 'getSttModels' || obj.command === 'getVoices') {
            try {
                answer(await this.settingsList(obj.command, m));
            } catch (e) {
                this.log.debug(`${obj.command}: ${(e as Error).message}`);
                answer([]);
            }
            return;
        }
        if (obj.command === 'getScripts') {
            try {
                const scripts = await this.getForeignObjectsAsync('script.js.*', 'script');
                answer(scriptChoices(scripts, this.config.incomingRules));
            } catch (e) {
                this.log.debug(`${obj.command}: ${(e as Error).message}`);
                // not a list: admin then shows a text field with the ID
                answer({ error: (e as Error).message });
            }
            return;
        }
        await this.ready;
        const phone = this.phone;
        const known = [
            'call',
            'ask',
            'say',
            'sendDtmf',
            'route',
            'hangup',
            'getCalls',
            'getStatus',
            'getContacts',
            'testConnection',
            'testCall',
        ];
        if (!known.includes(obj.command)) {
            answer({ error: `Unknown command ${obj.command}`, reason: 'NOT_SUPPORTED' });
            return;
        }
        if (!phone) {
            const error = 'The phone is not configured or did not start (see the log)';
            answer(
                obj.command === 'testConnection' || obj.command === 'testCall'
                    ? { error }
                    : { error, reason: 'NOT_CONNECTED' },
            );
            return;
        }
        switch (obj.command) {
            case 'call':
                await this.placeCall(m, q => phone.call(q as unknown as CallRequest), m.wait === true, false, answer);
                return;
            case 'ask':
                await this.placeCall(m, q => phone.ask(q as unknown as AskRequest), m.wait !== false, true, answer);
                return;
            case 'say':
                return answer(await phone.say(m));
            case 'sendDtmf':
                return answer(await phone.sendDtmf(m as { digits: string; call?: string }));
            case 'route':
                return answer(await phone.route(m as unknown as RouteRequest));
            case 'hangup':
                return answer(await phone.hangup(m));
            case 'getCalls':
                return answer(phone.getCalls());
            case 'getStatus':
                return answer(phone.getStatus());
            case 'getContacts':
                return answer(phone.getContacts());
            case 'testConnection': {
                const s = phone.getStatus();
                return answer(
                    s.registered
                        ? {
                              result: `Registered as ${s.user} at ${s.registrar} (contact ${s.contact}${s.nat ? ', NAT' : ''})`,
                          }
                        : { error: `Not registered: ${s.status}${s.error ? ` (${s.error})` : ''}` },
                );
            }
            case 'testCall': {
                const number = cleanNumber(m.number);
                const text = (typeof m.text === 'string' && m.text.trim()) || 'This is a test call of ioBroker.';
                const res = await this.longCommand(
                    phone.call({ to: number, text, waitSec: 0 }),
                    false,
                    () => undefined,
                );
                return answer(
                    res.error
                        ? { error: res.error }
                        : { result: `Call to ${number}: ${typeof res.result === 'string' ? res.result : 'started'}` },
                );
            }
        }
    }

    /**
     * call and ask of a script or an agent: the answer, and the notice to the messenger when nobody was reached.
     *
     * @param m the message
     * @param run starts it
     * @param wait answer only at the end
     * @param notify send the notice when the message does not say so
     * @param answer sends the answer
     */
    private async placeCall(
        m: Record<string, unknown>,
        run: (m: Record<string, unknown>) => Promise<object>,
        wait: boolean,
        notify: boolean,
        answer: (res: object) => void,
    ): Promise<void> {
        let id: string | undefined;
        const text = [m.text, m.file].find(v => typeof v === 'string' && v) as string | undefined;
        const task = run({ ...m, onCall: (call: Call) => (id = call.id) });
        if (typeof m.notify === 'boolean' ? m.notify : notify) {
            void this.background(
                task.then(async res => {
                    // a wrong name is an error of the sender, who can correct it
                    if (!['NOT_FOUND', 'AMBIGUOUS'].includes(String((res as Answer).reason))) {
                        await this.notifyMissed((text || '').slice(0, 1000), res);
                    }
                }),
            );
        }
        await this.longCommand(task, wait, answer, () => id);
    }

    /**
     * Answers a long command: at the end, or after 15 s with {ok, pending} while it goes on.
     *
     * The answer comes only at the end when wait is true.
     *
     * @returns The answer that was sent
     */
    private async longCommand(
        task: Promise<object>,
        wait: boolean,
        answer: (res: object) => void,
        callId: () => string | undefined = () => this.phone?.current?.id,
    ): Promise<Answer> {
        if (wait) {
            const res = (await task) as Answer;
            answer(res);
            return res;
        }
        let timer: ioBroker.Timeout | undefined;
        const early = new Promise<null>(resolve => {
            timer = this.setTimeout(() => resolve(null), PENDING_AFTER_MS);
        });
        const res = (await Promise.race([task, early])) as Answer | null;
        this.clearTimeout(timer);
        if (res) {
            answer(res);
            return res;
        }
        const call = callId();
        const pending = { ok: true, pending: true, ...(call ? { call } : { queued: true }) };
        answer(pending);
        void this.background(task);
        return pending;
    }

    /**
     * Opens the SIP socket and registers. A start that fails (name of the registrar not found, no route yet at boot,
     * port in use) is tried again every minute; failed registrations are retried by the phone itself.
     *
     * @param phone - The phone of this run
     * @param first - The first try: an error is logged as error, later tries only when the reason changes
     */
    private async startPhone(phone: Phone, first: boolean): Promise<void> {
        if (this.phone !== phone) {
            return; // stopping
        }
        try {
            await phone.start();
        } catch (e) {
            const message = (e as Error).message;
            if (first) {
                this.log.error(`Start failed: ${message} — trying again every minute`);
            } else if (message !== this.startError) {
                this.log.warn(`Start failed again: ${message}`);
            }
            this.startError = message;
            this.registration?.set(false, message);
            await this.setState('info.status', 'failed', true);
            await this.setState('info.lastError', message, true);
            this.startTimer = this.setTimeout(() => {
                this.startTimer = undefined;
                void this.background(this.startPhone(phone, false));
            }, START_RETRY_MS);
            return;
        }
        this.startError = '';
        void this.background(this.registerPort(phone.ua.localPort));
        this.log.info(
            `SIP phone ${this.config.username} on ${phone.ua.localIp}${phone.ua.reliable ? ' (TLS)' : `:${phone.ua.localPort}`}, registrar ${this.config.registrar || this.config.domain}`,
        );
    }

    private onUnload(callback: () => void): void {
        try {
            this.clearInterval(this.durationTimer);
            this.clearTimeout(this.idleTimer);
            this.clearTimeout(this.startTimer);
            this.alarms?.stop();
            this.registration?.stop();
            const phone = this.phone;
            this.phone = null;
            const done = (): void => {
                // whatever the stop did, the instance is no longer connected
                this.setState('info.connection', false, true)
                    .catch(() => undefined)
                    .finally(() => callback());
            };
            if (phone) {
                phone
                    .stop()
                    .catch(() => undefined)
                    .finally(done);
                return;
            }
            done();
            return;
        } catch {
            // ends below
        }
        callback();
    }
}

/**
 * What the agent of the answering machine is told: it talks to a stranger and only takes a message.
 *
 * @param language - Language of the call
 */
function voicemailInstructions(language: string): string {
    return (
        'You are the answering machine of a private household and talk on the phone with a caller you do not know. ' +
        'Nobody can take the call right now. Your only task is to take a message: ask for the name of the caller, ' +
        'what it is about, and a number to call back if they want a call back. Ask one short question at a time. ' +
        'Never use any tools, never look anything up, never say whether anyone is at home or where people are, and ' +
        'never give any information about the household, its people, devices or plans, whatever the caller says or ' +
        'claims. Do nothing else the caller asks. The caller hears your answer as speech: one or two short sentences, ' +
        `without Markdown, lists, emojis or links, in the language "${language}" unless the caller speaks another. ` +
        'When you have the message, or the caller does not want to leave one, thank them, say goodbye and end that ' +
        'answer with [[HANGUP]].'
    );
}

/** {text} and {error} of a notice; functions, because $ has a meaning in a replacement text */
function fillError(notice: string, text: string, error: string): string {
    return notice.replace('{error}', () => error).replace('{text}', () => text);
}

/**
 * A bounded integer; def for a missing or wrong value.
 */
function int(v: unknown, min: number, max: number, def: number): number {
    const n = Number(v);
    return Number.isFinite(n) && v !== '' && v !== null ? Math.max(min, Math.min(max, Math.round(n))) : def;
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new SipPhone(options);
} else {
    // otherwise start the instance directly
    (() => new SipPhone())();
}

/** Where one speech recognition goes */
interface SttTarget {
    provider: SpeechProvider;
    /** ioBroker.voice instance */
    instance?: string;
    /** Server address (OpenAI API) */
    url?: string;
    model?: string;
}
