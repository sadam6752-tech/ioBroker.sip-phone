# Older changes

### 0.2.3 (2026-12-26)

- (@sadam6752-tech) The help for AI agents describes the command `route` (voice menus) and the answering machine

### 0.2.2 (2026-12-26)

- (@Brainbug01) Keys of a mobile phone that arrive only as tones in the voice are recognized, e.g. for a PIN; can be switched off on the tab Audio

### 0.2.1 (2026-12-26)

- (@sadam6752-tech) Voice menus: the column PIN of a rule with a script is no longer ignored, the PIN is asked before the menu; for a menu that everybody may use, switch it off in the rule
- (@ipod86, @sadam6752-tech) README: a complete voice menu in Blockly and as a script

### 0.2.0 (2026-12-26)

- (@ipod86) Online SIP providers: SIP domain and authentication name, servers from DNS SRV, registration time of the provider; Record-Route; a call offered twice to the same account and keys of the Telekom; tested with the Telekom, Linphone and dus.net
- (@ipod86) Encryption: SIP over TLS and the audio over SRTP; tested with dus.net
- (@ipod86) Voice menus: incoming calls routed by a script, putting through, listening to the answering machine; own Blockly category Phone; a call rings at least 1 s before a script answers it (Telekom)
- (@sadam6752-tech) Rules for incoming calls and contacts can be switched off with a checkbox, the language is chosen from a list

### 0.1.9 (2026-12-24)

- (@ipod86) Answering machine: answers after a ring time, greeting or AI agent, recording with text, list in states, notice to Telegram
- (@sadam6752-tech) Answering machine: listen to the messages by phone with key 3 after the PIN

### 0.1.8 (2026-12-23)

- (@sadam6752-tech) Phone conversations without AI: commands for devices through ioBroker.smart-text2command (German and English)

### 0.1.7 (2026-12-23)

- (@ipod86) Speech output through ioBroker.sayit, with its voices to choose from in the settings
- (@ipod86) Blockly blocks: call, call and ask for a key, send keys, hang up, call result

### 0.1.6 (2026-12-23)

- (@sadam6752-tech) Two pauses can be set: after the person answers and between the key press and the confirmation of `ask` (tab Audio, or `startDelayMs` and `confirmDelayMs` per call)
- (@sadam6752-tech) `ask` with speech accepts a key that is pressed before the message starts
- (@sadam6752-tech) README: `ask` also takes a `file`

### 0.1.5 (2026-12-19)

- (@sadam6752-tech) Speech recognition per language in the table "Voices per language": e.g. Canary of ioBroker.voice for Russian, Whisper for German; the language of the call chooses

### 0.1.4 (2026-12-16)

- (@sadam6752-tech) The digits of the agent PIN stay out of `call.dtmf` also right before the prompt and after the last try
- (@sadam6752-tech) Every audio source is limited to 20 MB: also `iobfile://`, data URL and base64; a download stops at the limit
- (@sadam6752-tech) Needs admin 8 (the central credential store of the settings)
- (@sadam6752-tech) README and the help for AI agents in English only

### 0.1.3 (2026-12-15)

- (@sadam6752-tech) The digits of the agent PIN (wrong tries too) no longer appear in `call.dtmf`
- (@sadam6752-tech) Connection type `cloud`: speech output and recognition can use OpenRouter or OpenAI (optional)
- (@sadam6752-tech) A second call can no longer start while the speech of the first one is made
- (@sadam6752-tech) A failed start (registrar name not found, no route at boot, port in use) is tried again every minute
- (@sadam6752-tech) Stop time 4 s, so hang-up and de-registration finish; `info.connection` is set to false on stop
- (@sadam6752-tech) The speech test of the settings answers only admin and sends a stored key only to the saved server address
- (@sadam6752-tech) README examples in English

### 0.1.2 (2026-12-13)

- (@sadam6752-tech) The last labels that were still in English are translated
- (@sadam6752-tech) Background tasks (hang up, registration retry) log their errors

### 0.1.1 (2026-12-12)

- (@sadam6752-tech) `ask` can hand the call over to the AI agent: with `agent: '9'` the key 9 starts a conversation about the message (after the agent PIN)
- (@sadam6752-tech) `call` with `agent: true` calls someone to talk with the agent, with "1 to talk, 2 to decline" first or at once
- (@sadam6752-tech) Contacts: people are called by name (`to: 'Alex'`), their numbers are allowed; new command `getContacts`
- (@sadam6752-tech) The agent greets and addresses a person of the contacts by name, also in incoming calls

### 0.1.0 (2026-12-11)

- (@sadam6752-tech) Incoming calls by rules per caller number: a conversation with the AI agent (pi-agent) with speech recognition of ioBroker.voice or an OpenAI compatible server, or leave the call to the other phones / reject it
- (@sadam6752-tech) `ask` accepts a spoken answer (`speech: true`)
- (@sadam6752-tech) Speech of the same text is synthesized only once (cache)
- (@sadam6752-tech) Speech output also over OpenRouter, OpenAI or a compatible server (key in the adapter, in the credential store of admin or from its AI settings), with a voice and model per language and the gender of the voice for the agent
- (@sadam6752-tech) Speech recognition also over OpenRouter, with a fallback speech recognition of your choice
- (@sadam6752-tech) Fallback voice of ioBroker.voice per language
- (@sadam6752-tech) Agent PIN on the keypad before an incoming call reaches the agent

Older changes: [CHANGELOG_OLD.md](CHANGELOG_OLD.md)

### 0.0.1 (2026-12-11)

- (@sadam6752-tech) First version: registers as an IP phone at the FRITZ!Box, calls numbers, speaks a text (TTS of ioBroker.voice) or plays audio, asks for a confirmation digit with escalation over several numbers
