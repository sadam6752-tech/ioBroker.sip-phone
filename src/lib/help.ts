/*
 * The answer to the message "help" (common.supportedMessages.help): a fixed text for an AI agent (pi-agent) or a
 * script author and the commands, with the shared phone commands of the ioBroker.assistant catalog marked as
 * `standard`. The text never changes while the adapter runs (pi-agent keeps a fingerprint of it): no numbers, names
 * or settings in it — those come from getStatus and getCalls.
 *
 * Left out on purpose: testConnection and testCall only serve the admin settings.
 */

export const HELP = [
    'sip-phone is a telephone of ioBroker: it registers as an IP phone at a FRITZ!Box (or another SIP registrar) and',
    'makes calls that speak a message (text to speech of ioBroker.voice or of a speech server, or an audio file) and can wait for a digit the',
    'person presses. Typical use: voice alarms with confirmation ("water in the cellar, press 1"), calling all phones',
    'of the house, telling someone a message. Incoming calls are taken by rules of the settings (per caller number):',
    'a conversation with the AI agent (pi-agent), or left to the other phones. A PIN of the settings, typed on the',
    'keypad, can be required before the agent (a caller number can be faked). In such a conversation the caller',
    'talks to the agent itself (or, when the settings choose ioBroker.smart-text2command instead of pi-agent, gives it',
    'commands for devices in German or English: then the person does not talk with you); the agent gets the request with the conversation "phone:<caller number>" (plus "-female" or "-male" when the voice has a gender).',
    '',
    'Calls reach people: call and ask only on the explicit request of the user, or by a rule the user has set up.',
    'Which call to make:',
    '- The user wants to be called, or wants you to call someone, to TALK ("call me", "call Alex and give a report",',
    '  in any language): call {to, agent: true, text?} — the person then talks with you on the phone.',
    '  text is optional (the adapter greets the person by name); give it only for a reason or a report to start with.',
    '- Only a message to pass on, no conversation ("tell Alex that dinner is ready"): call {to, text} without agent.',
    '- A person must confirm (alarm): ask.',
    'The agent PIN of the settings is always asked before you talk on the phone: you cannot switch it off',
    '(agentPin: false is for scripts and is ignored when you send it).',
    'People: call getContacts first and pass the NAME of the contact in to (to: "Alex") — the adapter knows the number,',
    'the language and greets the person by name. Do not search ioBroker objects for people and do not put in a number',
    'yourself when the person is in the contacts. A number only when the user says it. Never make one up.',
    'Emergency numbers (110, 112 …) are',
    'refused by the adapter itself, and so is every number outside the allow list of its settings. FRITZ!Box internal',
    'numbers start with ** (e.g. **610 is a DECT handset, **9 rings all phones).',
    '',
    'Commands (sendTo("sip-phone.<instance>", command, message)); failures answer {error, reason} with reason',
    'NOT_CONNECTED (not registered), NOT_ALLOWED (number not allowed, hourly limit), BAD_REQUEST, BUSY (a call is',
    'running; one call at a time), NOT_FOUND / AMBIGUOUS (no or several contacts of that name, with candidates),',
    'NO_ANSWER (ask: nobody pressed a digit):',
    '- call {to, text?, file?, voice?, repeat?, ringSec?, startDelayMs?, wait?} → {ok, call, number, result, seconds}: calls to, says',
    '  text (or plays file) repeat times (default 1) and hangs up. Without text and file it only rings until answered.',
    '  result: answered, busy, no-answer, rejected, cancelled, failed. A voicemail that takes the call counts as',
    '  answered — use ask when a person must confirm. When the call takes longer than 15 s the answer is',
    '  {ok, pending: true, call} and the result follows in the state call.result; wait: true answers only at the end.',
    '  call {to, text?, agent: true, confirm?, agentPin?, agentGreeting?} calls to talk: the person talks to the AI',
    '  agent after the text (e.g. a report the user asked for, or "call me"); the agent is told the text. With confirm',
    '  (default: the setting of the contact, else true) the person first hears "press 1 to talk, 2 to decline" and the',
    '  answer is that of ask ({answer: "1", agent: true} or {answer: "2", label: "declined"}); without it the',
    '  conversation starts at once ({ok, agent: true, …}). The agent PIN is asked first unless agentPin: false.',
    '- ask {to, text or file, answers?, repeat?, timeoutSec?, confirmText?, voice?, ringSec?, startDelayMs?,',
    '  confirmDelayMs?, speech?, language?, agent?, agentPin?, agentGreeting?} → {answer,',
    '  label, text?, number, call, attempts}: calls to (a number or a list: called one after another until someone',
    '  confirms), says text up to repeat times (default 3) and waits up to timeoutSec (default 45) for a digit.',
    '  answers: {"1": "yes", "2": "no"} limits the accepted digits; without it any digit counts. speech: true also',
    '  accepts a spoken answer in language (de, en, ru …): the words of a label ("yes" → "1"), yes/no for yes/no',
    '  labels; without answers a spoken yes gives answer "yes". text is what was recognized.',
    '  Nobody → {error, reason: "NO_ANSWER", attempts}.',
    '  startDelayMs (also of call): pause after the person answered; confirmDelayMs: pause between the key press and',
    '  confirmText. 0-10000, default: the settings. Set them only when the user asks for it.',
    '  agent: "9" lets the key 9 hand the call over to a conversation with the AI agent about the message (after',
    '  the agent PIN; agentPin: false skips it, agentGreeting replaces the greeting): ask then answers at once with',
    '  {answer, label, agent: true, …} and the result of the call follows in call.result.',
    '  Waits until done: give sendTo a timeout of (ringSec + timeoutSec + 10) s per number, plus the pauses.',
    '- say {text | file, voice?, call?} → {ok} when spoken: speaks into the running call.',
    '- sendDtmf {digits, call?} → {ok}: sends digits into the running call (e.g. to open a door at an intercom).',
    '- hangup {call?} → {ok}: ends the running call.',
    '- getCalls {} → {calls: [{id, direction, number, name, state, result?, seconds, time?}]}: running and last calls.',
    '- getStatus {} → {registered, status, error?, user, registrar, contact, nat, codecs, since?, expires?}.',
    '- getContacts {} → {contacts: [{name, language?}]}: the people that may be called by name.',
    'text is at most 1000 characters. file: http(s) URL, iobfile://<instance>/<path>, data URL or base64 (WAV, MP3 …).',
    '',
    'States: sip-phone.<instance>.info.connection (true = registered), info.status; call.state (idle, dialing,',
    'ringing, connected, ended), call.direction (out, in), call.number, call.result (also missed: the caller hung up',
    'before), call.dtmf (digits of the running call), call.duration, call.heard and call.answer (last words of the',
    'caller and of the agent in a conversation);',
    'history.lastCalls (JSON). Writable: call.dial (number: call it, saying what was written to call.say before),',
    'call.say (text: speak into the running call, or remember it for the next call.dial), call.play (audio URL),',
    'call.sendDtmf (digits), call.hangup (true).',
].join('\n');

export interface HelpCommand {
    command: string;
    write: boolean;
    standard?: string;
}

export const COMMANDS: HelpCommand[] = [
    { command: 'help', write: false },
    { command: 'call', write: true, standard: 'phone.call' },
    { command: 'ask', write: true },
    { command: 'say', write: true },
    { command: 'sendDtmf', write: true },
    { command: 'route', write: true },
    { command: 'hangup', write: true, standard: 'phone.hangup' },
    { command: 'getCalls', write: false, standard: 'phone.getCalls' },
    { command: 'getStatus', write: false },
    { command: 'getContacts', write: false },
];

/** Answer to "help" */
export function helpAnswer(): { help: string; commands: HelpCommand[] } {
    return { help: HELP, commands: COMMANDS };
}
