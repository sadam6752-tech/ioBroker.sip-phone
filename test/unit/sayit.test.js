'use strict';

const { expect } = require('chai');
const { findSelectOptions } = require('../../build/lib/sayit');
const { synthesize } = require('../../build/lib/media');
const { TtsCache } = require('../../build/lib/tts-cache');

describe('sayit', () => {
    it('reads the voices from the language list of the sayit settings', () => {
        const config = {
            type: 'tabs',
            items: {
                _general: {
                    items: {
                        type: { type: 'select', options: [{ label: 'Browser', value: 'browser' }] },
                        engine: {
                            type: 'select',
                            options: [
                                { label: 'Google - Deutsch', value: 'de' },
                                { label: 'Polly - Vicki', value: 'de-DE_AP_Female_Vicki' },
                                { label: 'empty', value: '' },
                            ],
                        },
                    },
                },
            },
        };
        expect(findSelectOptions(config, 'engine')).to.deep.equal([
            { value: 'de', label: 'Google - Deutsch (de)' },
            { value: 'de-DE_AP_Female_Vicki', label: 'Polly - Vicki (de-DE_AP_Female_Vicki)' },
        ]);
        expect(findSelectOptions({ items: {} }, 'engine')).to.deep.equal([]);
    });

    it('takes the speech of sayit from `data` of the answer', async () => {
        // 0.1 s of silence, WAV 8 kHz mono 16 bit
        const samples = 800;
        const wav = Buffer.alloc(44 + samples * 2);
        wav.write('RIFF', 0);
        wav.writeUInt32LE(36 + samples * 2, 4);
        wav.write('WAVEfmt ', 8);
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(8000, 24);
        wav.writeUInt32LE(16000, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write('data', 36);
        wav.writeUInt32LE(samples * 2, 40);
        let sent;
        const host = {
            sendTo: async (instance, command, message) => {
                sent = { instance, command, message };
                return { data: wav.toString('base64'), contentType: 'audio/wav' };
            },
            readFile: () => Promise.reject(new Error('not needed')),
        };
        const pcm = await synthesize(host, { instance: 'sayit.0', voice: 'de', text: 'Hallo' });
        expect(sent).to.deep.equal({
            instance: 'sayit.0',
            command: 'synthesize',
            message: { text: 'Hallo', format: 'wav', voice: 'de' },
        });
        expect(pcm.length).to.equal(samples * 2); // 8 kHz to the 16 kHz of the adapter

        // the voice decides; without one sayit picks a voice of the language
        await synthesize(host, { instance: 'sayit.0', voice: 'de', language: 'ru', text: 'Hallo' });
        expect(sent.message).to.deep.equal({ text: 'Hallo', format: 'wav', voice: 'de' });
        await synthesize(host, { instance: 'sayit.0', language: 'ru', text: 'Привет' });
        expect(sent.message).to.deep.equal({ text: 'Привет', format: 'wav', language: 'ru' });
    });

    it('keeps the speech of two languages apart in the cache', () => {
        const key = { instance: 'sayit.0', text: 'Alarm' };
        expect(TtsCache.keyOf({ ...key, language: 'de' })).to.not.equal(TtsCache.keyOf({ ...key, language: 'ru' }));
    });
});
