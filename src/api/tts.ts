import type { Settings } from '../settings';
import { deepMerge, parseJsonObject } from '../settings';
import { base64ToBytes, parseWavHeader, pcm16ToFloat, sniffAudio } from '../lib/wav';
import { readSSE } from '../lib/sse';
import { HttpError, authHeaders, joinUrl, loggedFetch, requestLog, summarize } from './http';

export function buildSpeechBody(cfg: Settings['tts'], text: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    input: (cfg.textPrefix ?? '') + text,
    response_format: cfg.format,
  };
  if (cfg.voice) body.voice = cfg.voice;
  if (cfg.speed && cfg.speed !== 1) body.speed = cfg.speed;

  switch (cfg.style) {
    case 'audiocpp': {
      const options: Record<string, unknown> = {};
      if (cfg.instruct) options.instruct = cfg.instruct;
      if (cfg.language) options.language = cfg.language;
      if (Object.keys(options).length) body.options = options;
      break;
    }
    case 'flat':
      if (cfg.instruct) body.instruct = cfg.instruct;
      if (cfg.language) body.language = cfg.language;
      break;
    case 'openai':
      if (cfg.instruct) body.instructions = cfg.instruct;
      break;
  }
  return deepMerge(body, parseJsonObject(cfg.extraBody, 'TTS extra body'));
}

/**
 * Synthesizes `text` via OpenAI-style POST {base}/audio/speech and decodes it.
 * Accepts audio bytes (wav/mp3/ogg/flac or raw PCM16) or JSON with base64 audio.
 */
export async function synthesize(cfg: Settings['tts'], text: string, ctx: BaseAudioContext, signal?: AbortSignal): Promise<AudioBuffer> {
  const body = buildSpeechBody(cfg, text);
  const { res, logId, t0 } = await loggedFetch('tts', joinUrl(cfg.baseUrl, 'audio/speech'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(cfg.apiKey) },
    body: JSON.stringify(body),
    signal,
    logBody: summarize(body),
  });

  return decodeResponse(res, logId, cfg, ctx, signal, t0);
}

async function decodeResponse(res: Response, logId: number, cfg: Settings['tts'], ctx: BaseAudioContext, signal: AbortSignal | undefined, t0: number): Promise<AudioBuffer> {
  const ct = res.headers.get('content-type') ?? '';
  let bytes: Uint8Array;
  let sampleRate = cfg.pcmSampleRate;
  if (ct.includes('json')) {
    const j = await res.json();
    requestLog.update(logId, { detail: summarize(j) });
    const found = findAudioInJson(j);
    if (!found) throw new Error('TTS returned JSON without recognizable audio (see debug log)');
    if (found.url) {
      const r = await fetch(found.url, { signal });
      bytes = new Uint8Array(await r.arrayBuffer());
    } else {
      bytes = base64ToBytes(found.b64!);
    }
    if (found.sampleRate) sampleRate = found.sampleRate;
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
  }

  const container = sniffAudio(bytes);
  let buf: AudioBuffer;
  if (container === 'unknown') {
    // Raw little-endian PCM16 mono.
    const f = pcm16ToFloat(bytes);
    buf = ctx.createBuffer(1, Math.max(1, f.length), sampleRate);
    buf.copyToChannel(f as Float32Array<ArrayBuffer>, 0);
  } else {
    buf = await ctx.decodeAudioData(bytes.slice().buffer);
  }
  requestLog.update(logId, {
    ms: Math.round(performance.now() - t0),
    detail: `${ct || 'no content-type'} · ${container} · ${bytes.byteLength} bytes · ${buf.duration.toFixed(2)} s @ ${buf.sampleRate} Hz`,
  });
  return buf;
}

function findAudioInJson(j: any): { b64?: string; url?: string; sampleRate?: number } | null {
  const sr = j?.sample_rate ?? j?.sampleRate ?? j?.output?.audio?.sample_rate;
  const candidates = [j?.audio?.data, j?.audio, j?.data, j?.b64_json, j?.audio_base64, j?.wav, j?.output?.audio?.data];
  for (const c of candidates) if (typeof c === 'string' && c.length > 32) return { b64: c, sampleRate: sr };
  const url = j?.output?.audio?.url ?? j?.url ?? j?.audio_url;
  if (typeof url === 'string') return { url, sampleRate: sr };
  return null;
}

export type PcmSink = (pcm: Float32Array, sampleRate: number) => void;

export interface StreamStats {
  streamed: boolean;
  /** ms from request to first audio chunk. */
  firstChunkMs: number;
  totalMs: number;
  seconds: number;
  sampleRate: number;
}

/**
 * Streaming support is tracked per server + model: dialect profiles can route replies to different TTS models,
 * and one offline-only model (e.g. audio.cpp CosyVoice3) must not switch streaming off for the others.
 */
const streamKey = (cfg: Settings['tts']) => `${cfg.baseUrl}|${cfg.model}`;
/** Models whose server rejected a streaming request; later requests to them skip streaming. */
const streamingRejected = new Map<string, string>();
/** Per server: model id → "mode" from GET /models (audio.cpp reports "offline" / "streaming"). */
const modelModes = new Map<string, Promise<Record<string, string>>>();
/** The same, once loaded, for synchronous checks. */
const resolvedModes = new Map<string, Record<string, string>>();

export const ttsStreamingStatus = (cfg: Settings['tts']) => streamingRejected.get(streamKey(cfg)) ?? null;
export const resetTtsStreaming = () => {
  streamingRejected.clear();
  modelModes.clear();
  resolvedModes.clear();
};

/** Starts loading the server's model modes so ttsWillStream() can answer before the first reply. */
export function prefetchTtsModes(cfg: Settings['tts']): void {
  if (cfg.stream !== 'off') void isOfflineOnly(cfg);
}

/**
 * Whether synthesizeStream() will stream for this config, as far as is known right now: false for stream "off",
 * models that rejected streaming, and models the server reports as offline-only. Unknown counts as streaming.
 */
export function ttsWillStream(cfg: Settings['tts']): boolean {
  if (cfg.stream === 'off' || streamingRejected.has(streamKey(cfg))) return false;
  return resolvedModes.get(cfg.baseUrl)?.[cfg.model] !== 'offline';
}

/** True when the server says this model only runs offline, so streaming would just be rejected. */
async function isOfflineOnly(cfg: Settings['tts'], signal?: AbortSignal): Promise<boolean> {
  let modes = modelModes.get(cfg.baseUrl);
  if (!modes) {
    const baseUrl = cfg.baseUrl;
    modes = (async () => {
      try {
        const { res } = await loggedFetch('tts', joinUrl(cfg.baseUrl, 'models'), { headers: authHeaders(cfg.apiKey), signal });
        const data: unknown[] = (await res.json())?.data ?? [];
        const out: Record<string, string> = {};
        for (const m of data as { id?: unknown; mode?: unknown }[]) {
          if (typeof m?.id === 'string' && typeof m.mode === 'string') out[m.id] = m.mode;
        }
        if (modelModes.has(baseUrl)) resolvedModes.set(baseUrl, out); // skip if reset while loading
        return out;
      } catch {
        return {}; // no /models or no mode info: try streaming as before
      }
    })();
    modelModes.set(cfg.baseUrl, modes);
  }
  return (await modes)[cfg.model] === 'offline';
}

/**
 * Synthesizes `text`, delivering audio to `sink` as it arrives.
 * - stream "sse": POST {..., stream_format:"sse", response_format:"pcm"} → speech.audio.delta {audio: base64 PCM}
 * - stream "pcm": POST {..., stream_format:"audio", response_format:"pcm"} → raw chunked PCM
 * - stream "off" (or server ignored/rejected streaming): whole file, delivered as one chunk.
 * PCM is assumed s16le mono at cfg.pcmSampleRate unless a WAV header or sample_rate field says otherwise.
 */
export async function synthesizeStream(cfg: Settings['tts'], text: string, ctx: BaseAudioContext, sink: PcmSink, signal?: AbortSignal): Promise<StreamStats> {
  const t0 = performance.now();
  if (cfg.stream === 'off' || streamingRejected.has(streamKey(cfg)) || (await isOfflineOnly(cfg, signal))) {
    return wholeFile(cfg, text, ctx, sink, signal, t0);
  }

  const body = buildSpeechBody({ ...cfg, format: 'pcm' }, text);
  body.stream_format = cfg.stream === 'sse' ? 'sse' : 'audio';
  let res: Response, logId: number;
  try {
    ({ res, logId } = await loggedFetch('tts', joinUrl(cfg.baseUrl, 'audio/speech'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(cfg.apiKey) },
      body: JSON.stringify(body),
      signal,
      logBody: summarize(body),
    }));
  } catch (e) {
    // Typically: model entry not configured for streaming. audio.cpp v0.7 answers that with a 500
    // ("speech streaming requires a model configured with mode=streaming"). Fall back for the rest of the session.
    if (e instanceof HttpError && ((e.status >= 400 && e.status < 500) || /streaming/i.test(e.message))) {
      const msg = `TTS streaming rejected for model "${cfg.model}" (${e.status}); using non-streaming requests for it. Configure the audio.cpp model with "mode": "streaming" to enable it.`;
      streamingRejected.set(streamKey(cfg), msg);
      console.warn(msg, e.message);
      return wholeFile(cfg, text, ctx, sink, signal, t0);
    }
    throw e;
  }

  const ct = res.headers.get('content-type') ?? '';
  const pcm = new PcmAssembler(cfg.pcmSampleRate, sink);
  let firstChunkMs = -1;
  const mark = () => {
    if (firstChunkMs < 0) firstChunkMs = Math.round(performance.now() - t0);
  };

  if (ct.includes('text/event-stream')) {
    let events = 0;
    for await (const data of readSSE(res, signal)) {
      if (data === '[DONE]') break;
      let j: any;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      if (j.type === 'error' || j.error) throw new Error(`TTS stream error: ${j.error?.message ?? j.message ?? JSON.stringify(j)}`);
      const b64 = j.audio ?? j.delta ?? j.data;
      if (typeof b64 === 'string' && b64.length) {
        if (typeof j.sample_rate === 'number') pcm.sampleRate = j.sample_rate;
        mark();
        events++;
        pcm.push(base64ToBytes(b64));
      }
      if (j.type === 'speech.audio.done') break;
    }
    pcm.end();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const totalMs = Math.round(performance.now() - t0);
    requestLog.update(logId, { ms: totalMs, detail: `SSE · ${events} chunks · first chunk ${firstChunkMs} ms · ${pcm.seconds.toFixed(2)} s @ ${pcm.sampleRate} Hz` });
    return { streamed: true, firstChunkMs, totalMs, seconds: pcm.seconds, sampleRate: pcm.sampleRate };
  }

  const isRawPcm = cfg.stream === 'pcm' && !/json|mpeg|ogg|flac/.test(ct);
  if (isRawPcm && res.body) {
    const reader = res.body.getReader();
    const onAbort = () => reader.cancel().catch(() => {});
    signal?.addEventListener('abort', onAbort);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        mark();
        pcm.push(value);
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    pcm.end();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const totalMs = Math.round(performance.now() - t0);
    requestLog.update(logId, { ms: totalMs, detail: `raw PCM stream · ${ct || 'no content-type'} · first chunk ${firstChunkMs} ms · ${pcm.seconds.toFixed(2)} s @ ${pcm.sampleRate} Hz` });
    return { streamed: true, firstChunkMs, totalMs, seconds: pcm.seconds, sampleRate: pcm.sampleRate };
  }

  // Server ignored streaming and sent a complete file / JSON.
  const buf = await decodeResponse(res, logId, cfg, ctx, signal, t0);
  sink(buf.getChannelData(0), buf.sampleRate);
  const totalMs = Math.round(performance.now() - t0);
  return { streamed: false, firstChunkMs: totalMs, totalMs, seconds: buf.duration, sampleRate: buf.sampleRate };
}

async function wholeFile(cfg: Settings['tts'], text: string, ctx: BaseAudioContext, sink: PcmSink, signal: AbortSignal | undefined, t0: number): Promise<StreamStats> {
  const buf = await synthesize(cfg, text, ctx, signal);
  sink(buf.getChannelData(0), buf.sampleRate);
  const totalMs = Math.round(performance.now() - t0);
  return { streamed: false, firstChunkMs: totalMs, totalMs, seconds: buf.duration, sampleRate: buf.sampleRate };
}

/** Turns arbitrary byte chunks into float PCM: strips a WAV header if present, carries odd bytes. */
export class PcmAssembler {
  private carry: Uint8Array | null = null;
  private first = true;
  private bytesPerSample = 2;
  private float = false;
  private samples = 0;
  constructor(
    public sampleRate: number,
    private sink: PcmSink,
  ) {}

  get seconds() {
    return this.samples / this.sampleRate;
  }

  push(bytes: Uint8Array) {
    if (this.first) {
      this.first = false;
      const wav = parseWavHeader(bytes);
      if (wav) {
        this.sampleRate = wav.sampleRate;
        this.bytesPerSample = wav.bitsPerSample / 8;
        this.float = wav.format === 3;
        bytes = bytes.subarray(wav.dataOffset);
      }
    }
    if (this.carry) {
      const merged = new Uint8Array(this.carry.length + bytes.length);
      merged.set(this.carry);
      merged.set(bytes, this.carry.length);
      bytes = merged;
      this.carry = null;
    }
    const usable = bytes.length - (bytes.length % this.bytesPerSample);
    if (usable < bytes.length) this.carry = bytes.slice(usable);
    if (!usable) return;
    const chunk = bytes.subarray(0, usable);
    let f: Float32Array;
    if (this.float && this.bytesPerSample === 4) {
      f = new Float32Array(chunk.slice().buffer);
    } else {
      f = pcm16ToFloat(chunk);
    }
    this.samples += f.length;
    this.sink(f, this.sampleRate);
  }

  end() {
    this.carry = null;
  }
}
