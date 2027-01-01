/*
 * A conversation on the phone with an AI agent (pi-agent) or smart-text2command: greet, then turn by turn — listen to a phrase, turn it
 * into text, ask the agent, speak its answer. Half duplex: while the phone speaks it does not listen, so its own
 * voice coming back on the line is never taken for the caller (talking over the answer comes in a later stage).
 * A short tone every 2 s while the agent thinks tells the caller the line is still there.
 */

import { concat, silence, tone } from './audio/pcm';
import { isGoodbye, listen, phrasesFor, type Transcriber } from './speech';
import type { Call } from './call';
import type { Logger, Timers } from './types';

/** Mark of pi-agent: the answer is a question, the caller should answer (we listen anyway) */
const LISTEN_MARK = /\s*\[\[LISTEN\]\]\s*/g;
/** Mark of the answer that ends the call after it was spoken (answering machine with the agent) */
const HANGUP_MARK = /\s*\[\[HANGUP\]\]\s*/g;

export interface AgentAnswer {
    answer: string;
    /** Language of the answer, when the agent says it */
    language?: string;
}

export interface DialogDeps {
    timers: Timers;
    log: Logger;
    /** Text to speech samples in a language */
    speak(text: string, language: string): Promise<Int16Array>;
    stt: Transcriber;
    /** Asks the agent; throws on failure */
    ask(text: string, o: { conversation: string; language: string; requestId: string }): Promise<AgentAnswer>;
    /** What was heard and answered, for the states */
    onTurn?(t: { heard: string; answer?: string }): void;
}

export interface DialogOptions {
    language: string;
    /** Own greeting; '' = the built-in one */
    greeting?: string;
    /** Conversation of the agent; one per caller number keeps what was said before */
    conversation: string;
    /** Pause that ends a phrase */
    endSilenceMs: number;
    /** Hang up after this long without a word of the caller */
    idleHangupSec: number;
    /** The agent may end the call with [[HANGUP]] at the end of its answer (answering machine) */
    allowHangup?: boolean;
    /** Lowest level that counts as speech (default of the VAD: 400); lower for short answers of strangers */
    minLevel?: number;
    /** A key that leaves the conversation at any time (answering machine); runDialog returns it */
    leaveKey?: string;
    /** A key that skips the rest of the greeting: the caller can speak at once */
    skipKey?: string;
    /** Start of the request ids, when a call has more than one conversation (default: the id of the call) */
    requestPrefix?: string;
}

/** Waits, with the adapter's timers. */
function delay(timers: Timers, ms: number): Promise<void> {
    return new Promise(resolve => timers.setTimeout(resolve, ms));
}

/**
 * Runs the conversation until either side hangs up, or the caller presses the leave key.
 *
 * @returns 'left' after the leave key (the call goes on), else 'ended'
 */
export async function runDialog(call: Call, deps: DialogDeps, o: DialogOptions): Promise<'ended' | 'left'> {
    const { timers, log } = deps;
    const phrases = phrasesFor(o.language);
    let turn = 0;
    const connected = (): boolean => call.state === 'connected';
    const leave = { pressed: false, now: (): void => undefined };
    const leaving = new Promise<null>(resolve => (leave.now = () => resolve(null)));
    const greeting = { playing: true, skipped: false };
    const left = (): boolean => leave.pressed && connected();
    const onDigit = (d: string): void => {
        if (o.leaveKey && d === o.leaveKey && !leave.pressed) {
            leave.pressed = true;
            leave.now();
            call.rtp?.stopPlaying();
        } else if (o.skipKey && d === o.skipKey && greeting.playing && !greeting.skipped) {
            greeting.skipped = true;
            call.rtp?.stopPlaying();
        }
    };
    const say = async (text: string, language = o.language): Promise<void> => {
        if (!connected() || leave.pressed) {
            return;
        }
        const pcm = await deps.speak(text, language);
        if (!leave.pressed && !(greeting.playing && greeting.skipped)) {
            await call.rtp?.play(concat(pcm, silence(200)));
        }
    };
    const goodbye = async (): Promise<void> => {
        try {
            await say(phrases.goodbye);
        } catch {
            // hung up meanwhile
        }
        await call.hangup();
    };
    call.on('dtmf', onDigit);
    try {
        await delay(timers, 300); // the handset comes to the ear
        if (!greeting.skipped) {
            await say(o.greeting || phrases.greeting);
        }
        greeting.playing = false;
        if (greeting.skipped) {
            await say(phrases.mailbox.listening);
        }
        let lastWord = Date.now();
        while (connected()) {
            if (left()) {
                return 'left';
            }
            const rest = o.idleHangupSec * 1000 - (Date.now() - lastWord);
            if (rest <= 0) {
                log.info(`Call with ${call.number}: ${o.idleHangupSec} s without a word, hanging up`);
                await goodbye();
                return 'ended';
            }
            const heard = await listen(call, {
                timers,
                waitMs: rest,
                ignoreMs: 150,
                vad: {
                    endSilenceMs: o.endSilenceMs,
                    ...(o.minLevel ? { minLevel: o.minLevel, minSpeechMs: 150 } : {}),
                },
            });
            if (heard.kind === 'ended') {
                return 'ended';
            }
            if (heard.kind === 'silence') {
                continue;
            }
            lastWord = Date.now();
            let text = '';
            const t0 = Date.now();
            if (heard.kind === 'digit') {
                if (o.skipKey && heard.digit === o.skipKey) {
                    await say(phrases.mailbox.listening);
                    lastWord = Date.now();
                    continue;
                }
                // digits answer a question of the agent: 1 = yes, 2 = no
                if (heard.digit !== '1' && heard.digit !== '2') {
                    continue;
                }
                text = heard.digit === '1' ? phrases.yes : phrases.no;
            } else {
                try {
                    text = await deps.stt.transcribe(heard.pcm, o.language);
                } catch (e) {
                    log.warn((e as Error).message);
                    await say(phrases.failed);
                    continue;
                }
            }
            const sttMs = Date.now() - t0;
            if (!text) {
                await say(phrases.notUnderstood);
                continue;
            }
            if (isGoodbye(text)) {
                deps.onTurn?.({ heard: text });
                await goodbye();
                return 'ended';
            }
            deps.onTurn?.({ heard: text });
            turn++;
            const t1 = Date.now();
            let answer: AgentAnswer;
            try {
                const reached = await whileWaiting(
                    call,
                    timers,
                    // the leave key does not wait for the agent
                    Promise.race([
                        leaving,
                        deps.ask(text, {
                            conversation: o.conversation,
                            language: o.language,
                            requestId: `${o.requestPrefix || call.id}-${turn}`,
                        }),
                    ]),
                );
                if (!reached) {
                    continue; // left
                }
                answer = reached;
            } catch (e) {
                log.warn(`Agent: ${(e as Error).message}`);
                await say(phrases.failed);
                lastWord = Date.now();
                continue;
            }
            const agentMs = Date.now() - t1;
            const hangUp = !!o.allowHangup && answer.answer.includes('[[HANGUP]]');
            const reply = answer.answer.replace(LISTEN_MARK, ' ').replace(HANGUP_MARK, ' ').trim();
            deps.onTurn?.({ heard: text, answer: reply });
            if (!reply) {
                if (hangUp) {
                    await call.hangup();
                    return 'ended';
                }
                continue;
            }
            const t2 = Date.now();
            const pcm = await deps.speak(reply, answer.language || o.language);
            log.debug(
                `Turn ${turn} with ${call.number}: speech recognition ${sttMs} ms, agent ${agentMs} ms, ` +
                    `speech ${Date.now() - t2} ms`,
            );
            if (connected() && !leave.pressed) {
                await call.rtp?.play(concat(pcm, silence(200)));
            }
            if (hangUp) {
                await call.hangup();
                return 'ended';
            }
            lastWord = Date.now();
        }
    } catch (e) {
        if (connected()) {
            log.warn(`Call with ${call.number}: ${(e as Error).message}`);
            await call.hangup();
        }
    } finally {
        call.removeListener('dtmf', onDigit);
    }
    return 'ended';
}

/**
 * Waits for a promise and plays a soft tone every 2 s meanwhile.
 */
async function whileWaiting<T>(call: Call, timers: Timers, task: Promise<T>): Promise<T> {
    let done = false;
    const beep = concat(tone(660, 90, 0.12), silence(60), tone(660, 90, 0.12));
    const ticker = (async () => {
        while (!done && call.state === 'connected') {
            await delay(timers, 2000);
            if (!done && call.state === 'connected') {
                await call.rtp?.play(beep);
            }
        }
    })().catch(() => undefined);
    try {
        return await task;
    } finally {
        done = true;
        call.rtp?.stopPlaying();
        void ticker;
    }
}
