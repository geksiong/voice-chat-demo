import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prefetchTtsModes, resetTtsStreaming, synthesizeStream, ttsStreamingStatus, ttsWillStream } from '../src/api/tts';
import { SentenceSegmenter } from '../src/lib/text';
import { DEFAULT_SETTINGS } from '../src/settings';

/** Minimal BaseAudioContext: synthesize() only needs createBuffer for raw PCM. */
const ctx = {
  createBuffer: (_ch: number, len: number, sampleRate: number) => {
    const data = new Float32Array(len);
    return { sampleRate, duration: len / sampleRate, getChannelData: () => data, copyToChannel: (src: Float32Array) => data.set(src) };
  },
} as unknown as BaseAudioContext;

const pcm = () => new Response(new Uint8Array(4800), { headers: { 'content-type': 'application/octet-stream' } });
type Call = { url: string; body?: Record<string, unknown> };

function server(models: unknown, onSpeech: (body: Record<string, unknown>) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (url.endsWith('/models')) return models instanceof Response ? models : Response.json(models);
    return onSpeech(body);
  });
  return calls;
}
const tts = (model: string) => ({ ...DEFAULT_SETTINGS.tts, baseUrl: 'http://x/v1', model, stream: 'pcm' as const });
const speechCalls = (calls: Call[]) => calls.filter((c) => c.url.endsWith('/audio/speech'));

beforeEach(() => resetTtsStreaming());
afterEach(() => vi.unstubAllGlobals());

describe('per-model TTS streaming', () => {
  it('skips streaming for models the server reports as offline-only', async () => {
    const calls = server({ data: [{ id: 'qwen3-tts', mode: 'streaming' }, { id: 'cosyvoice3', mode: 'offline' }] }, () => pcm());
    const offline = await synthesizeStream(tts('cosyvoice3'), 'a', ctx, () => {});
    const streaming = await synthesizeStream(tts('qwen3-tts'), 'b', ctx, () => {});
    const [c1, c2] = speechCalls(calls);
    expect(c1.body?.stream_format).toBeUndefined();
    expect(offline.streamed).toBe(false);
    expect(c2.body?.stream_format).toBe('audio');
    expect(streaming.streamed).toBe(true);
    expect(calls.filter((c) => c.url.endsWith('/models'))).toHaveLength(1); // cached per server
    expect(ttsStreamingStatus(tts('cosyvoice3'))).toBeNull(); // known up front: no rejection notice
  });

  it('a streaming rejection only disables streaming for that model', async () => {
    const calls = server({ data: [] }, (b) =>
      b.model === 'picky' && b.stream_format ? new Response('{"error":"speech streaming requires mode=streaming"}', { status: 500 }) : pcm(),
    );
    await synthesizeStream(tts('picky'), 'a', ctx, () => {});
    expect(ttsStreamingStatus(tts('picky'))).toMatch(/rejected for model "picky"/);
    await synthesizeStream(tts('picky'), 'b', ctx, () => {});
    await synthesizeStream(tts('qwen3-tts'), 'c', ctx, () => {});
    const s = speechCalls(calls).map((c) => [c.body?.model, c.body?.stream_format ?? null]);
    expect(s).toEqual([['picky', 'audio'], ['picky', null], ['picky', null], ['qwen3-tts', 'audio']]);
    expect(ttsStreamingStatus(tts('qwen3-tts'))).toBeNull();
  });

  it('servers without /models or mode info keep streaming', async () => {
    const calls = server(new Response('not found', { status: 404 }), () => pcm());
    const r = await synthesizeStream(tts('qwen3-tts'), 'a', ctx, () => {});
    expect(r.streamed).toBe(true);
    expect(speechCalls(calls)[0].body?.stream_format).toBe('audio');
  });
});

describe('ttsWillStream (used to pick the first-segment split)', () => {
  it('knows offline-only models once the modes are prefetched', async () => {
    server({ data: [{ id: 'qwen3-tts', mode: 'streaming' }, { id: 'cosyvoice3', mode: 'offline' }] }, () => pcm());
    expect(ttsWillStream(tts('cosyvoice3'))).toBe(true); // unknown yet: assume streaming
    prefetchTtsModes(tts('qwen3-tts'));
    await vi.waitFor(() => expect(ttsWillStream(tts('cosyvoice3'))).toBe(false));
    expect(ttsWillStream(tts('qwen3-tts'))).toBe(true);
    expect(ttsWillStream({ ...tts('qwen3-tts'), stream: 'off' })).toBe(false);
  });
  it('is false after a streaming rejection', async () => {
    server({ data: [] }, (b) => (b.stream_format ? new Response('{"error":"streaming"}', { status: 500 }) : pcm()));
    await synthesizeStream(tts('picky'), 'a', ctx, () => {});
    expect(ttsWillStream(tts('picky'))).toBe(false);
  });
});

describe('early first segment', () => {
  const reply = '爬山的话，最重要的是穿一双防滑舒适的运动鞋，带够水和一些高能量的零食。另外，建议你出发前看看天气。';
  const run = (seg: SentenceSegmenter) => [...seg.push(reply), ...seg.flush()];
  it('splits the first clause at its comma for streaming TTS', () => {
    expect(run(new SentenceSegmenter({ firstSoftLimit: 4 }))[0]).toBe('爬山的话，');
  });
  it('keeps the whole first sentence by default (offline TTS)', () => {
    expect(run(new SentenceSegmenter())[0]).toBe('爬山的话，最重要的是穿一双防滑舒适的运动鞋，带够水和一些高能量的零食。');
  });
});
