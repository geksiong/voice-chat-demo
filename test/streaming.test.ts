import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { WebSocket } from 'ws';
import { StreamResampler, encodeWav, parseWavHeader, resample, floatToS16 } from '../src/lib/wav';
import { createSseParser } from '../src/lib/sse';
import { PcmAssembler } from '../src/api/tts';
import { attachAsrLiveRelay } from '../server/asrLiveRelay';

describe('StreamResampler', () => {
  it('chunked output matches one-shot resampling', () => {
    const input = Float32Array.from({ length: 4800 }, (_, i) => Math.sin(i / 7));
    const whole = resample(input, 48000, 16000);
    const r = new StreamResampler(48000, 16000);
    const parts: number[] = [];
    for (let i = 0; i < input.length; i += 128) parts.push(...r.process(input.subarray(i, i + 128)));
    expect(Math.abs(parts.length - whole.length)).toBeLessThanOrEqual(1);
    for (let i = 0; i < Math.min(parts.length, whole.length); i++) expect(parts[i]).toBeCloseTo(whole[i], 5);
  });
});

describe('PcmAssembler', () => {
  it('strips a WAV header, carries odd bytes across chunks', () => {
    const samples = Float32Array.from([0.1, -0.2, 0.3, -0.4, 0.5]);
    const wav = encodeWav(samples, 22050);
    expect(parseWavHeader(wav)?.sampleRate).toBe(22050);
    const out: number[] = [];
    let rate = 0;
    const a = new PcmAssembler(24000, (pcm, sr) => {
      out.push(...pcm);
      rate = sr;
    });
    a.push(wav.subarray(0, 47)); // header + 1.5 samples
    a.push(wav.subarray(47));
    a.end();
    expect(rate).toBe(22050);
    expect(out.length).toBe(5);
    out.forEach((v, i) => expect(v).toBeCloseTo(samples[i], 3));
  });
  it('treats headerless bytes as s16le at the configured rate', () => {
    let n = 0;
    let rate = 0;
    const a = new PcmAssembler(24000, (pcm, sr) => {
      n += pcm.length;
      rate = sr;
    });
    a.push(floatToS16(new Float32Array(100)));
    expect([n, rate]).toEqual([100, 24000]);
  });
});

describe('createSseParser', () => {
  it('handles events split at arbitrary points', () => {
    const got: string[] = [];
    const p = createSseParser((d) => got.push(d));
    const text = 'data: {"type":"a"}\n\ndata: {"type":"b"}\n\ndata: [DONE]\n\n';
    for (const ch of text) p(ch);
    expect(got).toEqual(['{"type":"a"}', '{"type":"b"}', '[DONE]']);
  });
});

describe('ASR live relay (integration with mock server)', () => {
  let mock: ChildProcess;
  let relayServer: http.Server;
  let relayPort = 0;
  const mockPort = 18090 + Math.floor(Math.random() * 500);

  beforeAll(async () => {
    mock = spawn(process.execPath, ['mock/server.mjs', String(mockPort)], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((r) => mock.stdout!.once('data', () => r()));
    relayServer = http.createServer();
    attachAsrLiveRelay(relayServer, { path: '/proxy/asr-live', target: `http://127.0.0.1:${mockPort}` });
    await new Promise<void>((r) => relayServer.listen(0, '127.0.0.1', () => r()));
    relayPort = (relayServer.address() as { port: number }).port;
  });
  afterAll(() => {
    mock?.kill();
    relayServer?.close();
  });

  it('streams PCM and receives partial + final transcript events', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/proxy/asr-live?model=qwen3-asr&sample_rate=16000&channels=1&sample_format=s16le`);
    const events: any[] = [];
    let partialsBeforeEnd = 0;
    let ended = false;
    const parse = createSseParser((d) => {
      if (d === '[DONE]') return;
      const j = JSON.parse(d);
      events.push(j);
      if (!ended && j.type === 'transcript.text.delta') partialsBeforeEnd++;
    });
    const done = new Promise<void>((resolve, reject) => {
      ws.on('message', (m) => {
        const msg = JSON.parse(m.toString());
        if (msg.type === 'data') parse(msg.chunk);
        if (msg.type === 'error') reject(new Error(msg.message));
        if (msg.type === 'end') resolve();
      });
    });
    await new Promise<void>((r) => ws.on('open', () => r()));
    const chunk = floatToS16(new Float32Array(1600)); // 100 ms
    for (let i = 0; i < 20; i++) {
      ws.send(chunk);
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 100));
    ended = true;
    ws.send(JSON.stringify({ type: 'end' }));
    await done;
    expect(partialsBeforeEnd).toBeGreaterThan(0); // transcript arrived while audio was still uploading
    const final = events.find((e) => e.type === 'transcript.text.done');
    expect(final.text).toMatch(/<asr_text>/);
    const joined = events.filter((e) => e.type === 'transcript.text.delta').map((e) => e.delta).join('');
    expect(joined).toBe(final.text);
  });

  it('reports upstream connection errors to the client', async () => {
    const bad = http.createServer();
    attachAsrLiveRelay(bad, { path: '/x', target: 'http://127.0.0.1:1' });
    await new Promise<void>((r) => bad.listen(0, '127.0.0.1', () => r()));
    const port = (bad.address() as { port: number }).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/x?model=m`);
    const msg = await new Promise<any>((r) => ws.on('message', (m) => r(JSON.parse(m.toString()))));
    expect(msg.type).toBe('error');
    bad.close();
  });
});
