import type { Settings } from '../settings';
import { createSseParser } from '../lib/sse';
import { parseAsrOutput } from '../lib/text';
import { StreamResampler, floatToS16 } from '../lib/wav';
import { logStart, requestLog } from './http';
import type { AsrResult } from './asr';

const LIVE_RATE = 16000;

function wsUrl(url: string): string {
  if (/^wss?:\/\//.test(url)) return url;
  const base = new URL(url, location.href);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return base.toString();
}

/** Text to display for a partial transcript (hides a still-incomplete Qwen3 "language X<asr_text>" prefix). */
function displayText(raw: string): string {
  if (/^\s*language\b/i.test(raw) && !raw.includes('<asr_text>')) return '';
  return parseAsrOutput(raw).text;
}

/**
 * One live-transcription session: push audio while the user speaks, get partial
 * transcripts via `onPartial`, call end() when speech ends to get the final text.
 *
 * Wire format to the ASR server (via the relay): 16 kHz mono s16le PCM, chunked;
 * response is SSE: transcript.text.delta {delta} …, transcript.text.done {text}, [DONE].
 */
export class LiveTranscriber {
  private ws: WebSocket;
  private open = false;
  private outbox: (ArrayBuffer | string)[] = [];
  private resampler: StreamResampler;
  private committed = '';
  private partial = '';
  private finalText: string | undefined;
  private settled = false;
  private endRequested = false;
  private resolveDone!: (r: AsrResult) => void;
  private rejectDone!: (e: Error) => void;
  private done: Promise<AsrResult>;
  private logId: number;
  private t0 = performance.now();
  private sentSamples = 0;
  private parse = createSseParser((d) => this.onEvent(d));

  constructor(
    cfg: Settings['asr'],
    inputRate: number,
    private onPartial: (text: string) => void = () => {},
  ) {
    this.resampler = new StreamResampler(inputRate, LIVE_RATE);
    const params = new URLSearchParams({ model: cfg.liveModel || cfg.model, sample_rate: String(LIVE_RATE), channels: '1', sample_format: 's16le' });
    if (cfg.language) params.set('language', cfg.language);
    if (cfg.prompt) params.set('prompt', cfg.prompt);
    if (cfg.apiKey) params.set('key', cfg.apiKey);
    const url = `${wsUrl(cfg.liveUrl)}?${params}`;
    this.logId = logStart('asr', 'WS', url.replace(/([?&]key=)[^&]*/, '$1***'), `live PCM 16 kHz s16le (model ${params.get('model')})`);

    this.done = new Promise<AsrResult>((res, rej) => {
      this.resolveDone = res;
      this.rejectDone = rej;
    });
    this.done.catch(() => {}); // avoid unhandled rejection if nobody awaits (aborted sessions)

    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => {
      this.open = true;
      for (const m of this.outbox) this.ws.send(m);
      this.outbox = [];
    };
    this.ws.onmessage = (ev) => {
      let m: any;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (m.type === 'data') this.parse(m.chunk);
      else if (m.type === 'error') this.fail(new Error(`Live ASR${m.status ? ` ${m.status}` : ''}: ${m.message}`));
      else if (m.type === 'end') this.finish();
    };
    this.ws.onerror = () => this.fail(new Error(`Live ASR: WebSocket error (${cfg.liveUrl}) — is the relay running?`));
    this.ws.onclose = () => {
      if (this.endRequested) this.finish();
      else this.fail(new Error('Live ASR: connection closed unexpectedly'));
    };
  }

  /** Audio at the input rate given to the constructor. */
  push(samples: Float32Array) {
    if (this.settled || this.endRequested) return;
    const r = this.resampler.process(samples);
    if (!r.length) return;
    this.sentSamples += r.length;
    this.send(floatToS16(r).buffer as ArrayBuffer);
  }

  /** Signals end of speech and resolves with the final transcript. */
  end(timeoutMs = 20000): Promise<AsrResult> {
    if (!this.endRequested && !this.settled) {
      this.endRequested = true;
      this.t0 = performance.now(); // measure finalization latency from end of speech
      this.send(JSON.stringify({ type: 'end' }));
      setTimeout(() => this.fail(new Error('Live ASR: timed out waiting for the final transcript')), timeoutMs);
    }
    return this.done;
  }

  abort() {
    if (!this.settled) {
      this.settled = true;
      requestLog.update(this.logId, { detail: 'aborted', ms: Math.round(performance.now() - this.t0) });
      this.rejectDone(new DOMException('Aborted', 'AbortError'));
    }
    this.ws.close();
  }

  private send(m: ArrayBuffer | string) {
    if (this.open && this.ws.readyState === WebSocket.OPEN) this.ws.send(m);
    else if (this.ws.readyState === WebSocket.CONNECTING) this.outbox.push(m);
  }

  private onEvent(data: string) {
    if (data === '[DONE]') return this.finish();
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    switch (j.type) {
      case 'transcript.text.delta':
        this.committed += j.delta ?? j.text ?? '';
        this.partial = '';
        break;
      case 'transcript.text.partial': // revisable hypothesis (replaces previous partial)
        this.partial = j.text ?? j.delta ?? '';
        break;
      case 'transcript.text.done':
        this.finalText = j.text ?? j.transcript ?? this.committed;
        break;
      case 'error':
        return this.fail(new Error(`Live ASR: ${j.message ?? j.error?.message ?? data}`));
      default:
        if (j.error) return this.fail(new Error(`Live ASR: ${j.error.message ?? JSON.stringify(j.error)}`));
        return;
    }
    if (!this.settled) this.onPartial(displayText(this.committed + this.partial));
  }

  private finish() {
    if (this.settled) return;
    this.settled = true;
    const raw = this.finalText ?? this.committed + this.partial;
    const parsed = parseAsrOutput(raw);
    const ms = Math.round(performance.now() - this.t0);
    requestLog.update(this.logId, { ms, status: 200, detail: `${(this.sentSamples / LIVE_RATE).toFixed(2)} s audio sent · final ${ms} ms after end of speech\n${raw}` });
    this.resolveDone({ text: parsed.text, language: parsed.language });
    this.ws.close();
  }

  private fail(e: Error) {
    if (this.settled) return;
    this.settled = true;
    requestLog.update(this.logId, { detail: e.message, error: true, ms: Math.round(performance.now() - this.t0) });
    this.rejectDone(e);
    this.ws.close();
  }
}
