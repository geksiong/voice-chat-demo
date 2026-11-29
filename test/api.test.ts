import { describe, expect, it } from 'vitest';
import { buildSpeechBody } from '../src/api/tts';
import { DEFAULT_SETTINGS, deepMerge } from '../src/settings';
import { encodeWav, pcm16ToFloat, resample, sniffAudio, base64ToBytes, bytesToBase64 } from '../src/lib/wav';
import { readSSE } from '../src/lib/sse';

describe('buildSpeechBody', () => {
  const base = { ...DEFAULT_SETTINGS.tts, voice: 'Eric', instruct: '用四川话说', language: 'Chinese' };
  it('audio.cpp style nests options', () => {
    expect(buildSpeechBody({ ...base, style: 'audiocpp' }, 'hi')).toEqual({
      model: 'qwen3-tts', input: 'hi', response_format: 'wav', voice: 'Eric',
      options: { instruct: '用四川话说', language: 'Chinese' },
    });
  });
  it('flat style', () => {
    const b = buildSpeechBody({ ...base, style: 'flat' }, 'hi');
    expect(b.instruct).toBe('用四川话说');
    expect(b.language).toBe('Chinese');
  });
  it('openai style + extra body merge / removal', () => {
    const b = buildSpeechBody({ ...base, style: 'openai', extraBody: '{"voice":null,"seed":"7"}' }, 'hi');
    expect(b.instructions).toBe('用四川话说');
    expect(b.voice).toBeUndefined();
    expect(b.seed).toBe('7');
  });
});

describe('dialect TTS overrides', async () => {
  const { Controller } = await import('../src/controller');
  const { DEFAULT_SETTINGS: D } = await import('../src/settings');
  it('applies profile model/voice/instruct and merges extra JSON', () => {
    const s = structuredClone(D);
    s.tts.extraBody = '{"seed":"1"}';
    s.dialect.profiles = s.dialect.profiles.map((p) =>
      p.id === 'minnan' ? { ...p, model: 'qwen3-tts-base', extraBody: '{"voice_ref":"voices/minnan.wav","reference_text":"你食饱未"}' } : p,
    );
    const c = new Controller(s);
    const t = c.ttsConfigFor('minnan');
    expect(t.model).toBe('qwen3-tts-base');
    expect(t.instruct).toBe(''); // no profile instruct: the global one (empty) applies
    expect(t.voice).toBe('vivian-minnan');
    expect(t.textPrefix).toBe('(闽南话)');
    expect(t.pcmSampleRate).toBe(48000);
    expect(t.prebufferMs).toBe(500);
    expect(buildSpeechBody(t, '你食饱未？')).toMatchObject({ model: 'qwen3-tts-base', input: '(闽南话)你食饱未？', seed: '1', voice_ref: 'voices/minnan.wav' });
    // other dialects keep the global values
    const m = c.ttsConfigFor('mandarin');
    expect([m.textPrefix, m.pcmSampleRate, m.prebufferMs]).toEqual(['', 24000, 150]);
    expect(buildSpeechBody(m, '你好').input).toBe('你好');
    expect(c.ttsConfigFor(undefined)).toBe(s.tts);
  });
});

describe('deepMerge', () => {
  it('merges nested objects', () => {
    expect(deepMerge({ a: { b: 1, c: 2 } }, { a: { c: 3 } })).toEqual({ a: { b: 1, c: 3 } });
  });
});

describe('wav helpers', () => {
  it('encodes a valid wav and round-trips samples', () => {
    const s = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const w = encodeWav(s, 16000);
    expect(sniffAudio(w)).toBe('wav');
    const back = pcm16ToFloat(w.subarray(44));
    expect(back[1]).toBeCloseTo(0.5, 3);
    expect(back[4]).toBeCloseTo(-1, 3);
  });
  it('resamples length', () => {
    expect(resample(new Float32Array(48000), 48000, 16000).length).toBe(16000);
  });
  it('base64 round-trip', () => {
    const b = new Uint8Array([1, 2, 3, 250]);
    expect([...base64ToBytes(bytesToBase64(b))]).toEqual([1, 2, 3, 250]);
    expect([...base64ToBytes('data:audio/wav;base64,' + bytesToBase64(b))]).toEqual([1, 2, 3, 250]);
  });
});

describe('readSSE', () => {
  it('parses events split across chunks with CRLF', async () => {
    const enc = new TextEncoder();
    const parts = ['data: {"a":1}\r\n\r\nda', 'ta: {"a":2}\n\n: comment\n\ndata: [DONE]\n\n'];
    const body = new ReadableStream({
      start(c) {
        parts.forEach((p) => c.enqueue(enc.encode(p)));
        c.close();
      },
    });
    const out: string[] = [];
    for await (const d of readSSE(new Response(body))) out.push(d);
    expect(out).toEqual(['{"a":1}', '{"a":2}', '[DONE]']);
  });
});
