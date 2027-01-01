'use strict';

const assert = require('node:assert/strict');
const {
    serverSynthesize,
    voicesForLanguage,
    voiceFitsLanguage,
    clearModelList,
    DEFAULT_MODEL,
} = require('../../build/lib/tts-server');
const { toWav, serverSttModels } = require('../../build/lib/speech');

const MODELS = {
    data: [
        { id: 'heygen/heygen-voice-1-turbo', name: 'HeyGen Voice Turbo', supported_voices: ['Anna', 'Max'] },
        { id: 'azure/mai', name: 'MAI', supported_voices: ['de-DE-Klaus:MAI', 'ru-RU-Dmitry:MAI', 'en-US-Ava:MAI'] },
    ],
};

/** A fake fetch: the model list, and speech answered with the given body */
function fakeFetch(speech, opts = {}) {
    const calls = [];
    const f = async (url, init) => {
        calls.push({ url, init });
        if (String(url).includes('/models')) {
            return new Response(JSON.stringify(MODELS), { status: 200 });
        }
        if (opts.status) {
            return new Response('quota exceeded', { status: opts.status });
        }
        return new Response(speech, { status: 200, headers: { 'content-type': opts.type || 'audio/pcm' } });
    };
    f.calls = calls;
    return f;
}

/** One second of raw 16-bit PCM at the rate */
const rawSecond = rate => Buffer.alloc(rate * 2, 1);

describe('speech over a server', () => {
    beforeEach(() => clearModelList());

    it('raw PCM of OpenRouter is read as 24 kHz unless the content type names a rate', async () => {
        const f = fakeFetch(rawSecond(24000));
        const pcm = await serverSynthesize(
            { provider: 'openrouter', apiKey: 'k', fetchImpl: f },
            { text: 'Hallo', language: 'de' },
        );
        assert.equal(pcm.length, 16_000);
        const speech = f.calls.find(c => c.url.endsWith('/audio/speech'));
        assert.equal(speech.url, 'https://openrouter.ai/api/v1/audio/speech');
        const body = JSON.parse(speech.init.body);
        assert.equal(body.model, DEFAULT_MODEL.openrouter);
        assert.equal(body.response_format, 'pcm');
        assert.equal(body.voice, 'Anna', 'first voice of the model');
        assert.equal(speech.init.headers.Authorization, 'Bearer k');

        const g = fakeFetch(rawSecond(16000), { type: 'audio/pcm;rate=16000' });
        const pcm16 = await serverSynthesize(
            { provider: 'openrouter', apiKey: 'k', voice: 'Max', fetchImpl: g },
            { text: 'Hallo' },
        );
        assert.equal(pcm16.length, 16_000);
    });

    it('a locale voice is taken only for its language, else the first of the model for the language', async () => {
        const f = fakeFetch(rawSecond(24000));
        await serverSynthesize(
            { provider: 'openrouter', apiKey: 'k', model: 'azure/mai', voice: 'de-DE-Klaus:MAI', fetchImpl: f },
            { text: 'Привет', language: 'ru' },
        );
        const body = JSON.parse(f.calls.find(c => c.url.endsWith('/audio/speech')).init.body);
        assert.equal(body.voice, 'ru-RU-Dmitry:MAI');
        assert.deepEqual(voicesForLanguage(['de-DE-a', 'ru-RU-b'], 'ru'), ['ru-RU-b']);
        assert.deepEqual(voicesForLanguage(['Kore', 'george'], 'ru'), ['Kore', 'george']);
        assert.ok(voiceFitsLanguage('Kore', 'ru'));
        assert.ok(!voiceFitsLanguage('de_DE-thorsten-low', 'ru'));
    });

    it('a compatible server is asked for WAV at its own address', async () => {
        const wav = toWav(new Int16Array(16_000));
        const f = fakeFetch(wav, { type: 'audio/wav' });
        const pcm = await serverSynthesize(
            { provider: 'openai', url: 'http://10.0.0.5:8000/v1/', fetchImpl: f },
            { text: 'Hello', language: 'en' },
        );
        assert.equal(pcm.length, 16_000);
        const speech = f.calls[0];
        assert.equal(speech.url, 'http://10.0.0.5:8000/v1/audio/speech');
        const body = JSON.parse(speech.init.body);
        assert.equal(body.response_format, 'wav');
        assert.equal(body.voice, 'alloy');
        assert.equal(speech.init.headers.Authorization, undefined, 'no key, no header');
    });

    it('an error of the server is reported with its status', async () => {
        const f = fakeFetch(Buffer.alloc(0), { status: 402 });
        await assert.rejects(
            serverSynthesize({ provider: 'openrouter', apiKey: 'k', voice: 'Anna', fetchImpl: f }, { text: 'x' }),
            /HTTP 402 quota exceeded/,
        );
        await assert.rejects(
            serverSynthesize({ provider: 'openrouter', fetchImpl: f }, { text: 'x' }),
            /needs an API key/,
        );
    });
});

describe('models of a speech recognition server', () => {
    it('takes the models marked for speech recognition (speaches)', async () => {
        let asked = '';
        const f = async url => {
            asked = url;
            return new Response(
                JSON.stringify({
                    data: [
                        { id: 'deepdml/faster-whisper-large-v3-turbo-ct2', task: 'automatic-speech-recognition' },
                        { id: 'speaches-ai/Kokoro-82M', task: 'text-to-speech' },
                    ],
                }),
            );
        };
        assert.deepEqual(await serverSttModels('http://10.0.0.5:8010/v1/', undefined, f), [
            'deepdml/faster-whisper-large-v3-turbo-ct2',
        ]);
        assert.equal(asked, 'http://10.0.0.5:8010/v1/models');
    });

    it('without marks only the ids that name a transcription model', async () => {
        const f = async () =>
            new Response(
                JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'whisper-1' }, { id: 'gpt-4o-transcribe' }] }),
            );
        assert.deepEqual(await serverSttModels('https://api.openai.com/v1', 'k', f), [
            'whisper-1',
            'gpt-4o-transcribe',
        ]);
    });
});

describe('A speech server that hangs', () => {
    it('is given up after timeoutMs', async () => {
        const f = (url, o) =>
            new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(o.signal.reason)));
        const keepAlive = setTimeout(() => undefined, 2000); // the timer of AbortSignal does not hold the process
        const begin = Date.now();
        await assert.rejects(
            serverSynthesize(
                { provider: 'openai', url: 'http://x/v1', voice: 'a', timeoutMs: 50, fetchImpl: f },
                { text: 'x' },
            ),
            /timeout/,
        );
        clearTimeout(keepAlive);
        assert.ok(Date.now() - begin < 1500);
    });
});
