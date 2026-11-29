export interface SpeechItem {
  text: string;
  /** Message the audio belongs to. */
  msgId: string;
  /** Original (display) text of the segment, recorded as "heard" once playback starts. */
  raw: string;
  /** Dialect profile to voice this segment with. */
  dialectId?: string;
}

export interface SpeechEvents {
  onBusyChange: (busy: boolean) => void;
  /** Fired when the segment's first audio actually becomes audible. */
  onSegmentStart: (item: SpeechItem) => void;
  onError: (err: Error) => void;
}

export type PcmSink = (pcm: Float32Array, sampleRate: number) => void;
/** Synthesizes an item, pushing audio chunks to `sink` as they arrive (one chunk for non-streaming TTS). */
type Synth = (item: SpeechItem, signal: AbortSignal, sink: PcmSink) => Promise<unknown>;

interface Chunk {
  pcm: Float32Array;
  sampleRate: number;
}

/** Single-consumer async buffer between a synthesis request and playback. */
class ChunkBuffer {
  private chunks: Chunk[] = [];
  private done = false;
  private error: unknown;
  private wake?: () => void;

  push(c: Chunk) {
    this.chunks.push(c);
    this.wake?.();
  }

  finish(error?: unknown) {
    this.done = true;
    this.error = error;
    this.wake?.();
  }

  get finished() {
    return this.done;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Chunk> {
    let i = 0;
    for (;;) {
      if (i < this.chunks.length) {
        yield this.chunks[i++];
      } else if (this.done) {
        if (this.error) throw this.error;
        return;
      } else {
        await new Promise<void>((r) => (this.wake = r));
        this.wake = undefined;
      }
    }
  }
}

interface Queued {
  item: SpeechItem;
  audio: ChunkBuffer;
}

/**
 * Ordered TTS pipeline with streaming playback.
 *
 * - Synthesis requests run one at a time, ahead of playback (the next sentence is
 *   being synthesized while the current one plays).
 * - Audio chunks are scheduled back-to-back on the AudioContext clock, so streamed
 *   chunks and consecutive sentences play without gaps.
 * - When starting from silence, `prebufferMs` of audio is collected first to absorb
 *   jitter; if the stream underruns, playback resumes as soon as data arrives.
 * - stop() cancels requests and silences everything immediately (barge-in).
 */
export class SpeechPipeline {
  private gen = 0;
  private abort = new AbortController();
  private chain: Promise<unknown> = Promise.resolve();
  private queue: Queued[] = [];
  private pumping = false;
  private sources = new Set<AudioBufferSourceNode>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  /** AudioContext time at which the next chunk should start. */
  private nextTime = 0;
  private wake?: () => void;
  private _busy = false;

  constructor(
    private getCtx: () => AudioContext,
    private synth: Synth,
    private ev: SpeechEvents,
    /** Start-up buffer for an item (dialects can use TTS models with different streaming behaviour). */
    private prebufferMs: (item: SpeechItem) => number = () => 150,
  ) {}

  get busy() {
    return this._busy;
  }

  enqueue(item: SpeechItem) {
    const gen = this.gen;
    const signal = this.abort.signal;
    const audio = new ChunkBuffer();
    const run = this.chain.then(async () => {
      if (gen !== this.gen) return;
      await this.synth(item, signal, (pcm, sampleRate) => audio.push({ pcm, sampleRate }));
    });
    run.then(
      () => audio.finish(),
      (e) => audio.finish(e),
    );
    this.chain = run.catch(() => {});
    this.queue.push({ item, audio });
    this.setBusy(true);
    this.wake?.();
    void this.pump();
  }

  stop() {
    this.gen++;
    this.abort.abort();
    this.abort = new AbortController();
    this.queue = [];
    this.chain = Promise.resolve();
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* not started */
      }
    }
    this.sources.clear();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.nextTime = 0;
    this.wake?.();
    this.pumping = false;
    this.setBusy(false);
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const gen = this.gen;
    const ctx = this.getCtx();
    while (gen === this.gen) {
      const next = this.queue.shift();
      if (next) {
        try {
          await this.play(next, gen);
        } catch (e) {
          if (gen === this.gen && (e as Error).name !== 'AbortError') this.ev.onError(e as Error);
        }
        continue;
      }
      // Queue empty: wait for scheduled audio to finish, or for a new item.
      const remaining = this.nextTime - ctx.currentTime;
      if (remaining <= 0.005) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, remaining * 1000 + 10);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = undefined;
    }
    if (gen === this.gen) {
      this.pumping = false;
      this.setBusy(false);
    }
  }

  private async play({ item, audio }: Queued, gen: number) {
    const ctx = this.getCtx();
    const prebuffer = this.prebufferMs(item) / 1000;
    let started = false;
    let pending: Chunk[] = [];
    let pendingSec = 0;

    const flushPending = () => {
      for (const c of pending) {
        this.schedule(ctx, c, started ? undefined : item, gen);
        started = true;
      }
      pending = [];
      pendingSec = 0;
    };

    for await (const chunk of audio) {
      if (gen !== this.gen) return;
      if (chunk.pcm.length === 0) continue;
      pending.push(chunk);
      pendingSec += chunk.pcm.length / chunk.sampleRate;
      // Audio still queued ahead of us counts toward the jitter buffer.
      const ahead = Math.max(0, this.nextTime - ctx.currentTime);
      if (ahead + pendingSec >= prebuffer || audio.finished) flushPending();
    }
    if (gen === this.gen && pending.length) flushPending();
  }

  private schedule(ctx: AudioContext, chunk: Chunk, firstOf: SpeechItem | undefined, gen: number) {
    const now = ctx.currentTime;
    // Starting from silence or after an underrun: start just ahead of "now".
    if (this.nextTime < now + 0.01) this.nextTime = now + 0.02;
    const buf = ctx.createBuffer(1, chunk.pcm.length, chunk.sampleRate);
    buf.copyToChannel(chunk.pcm as Float32Array<ArrayBuffer>, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.onended = () => this.sources.delete(src);
    this.sources.add(src);
    src.start(this.nextTime);
    if (firstOf) {
      const delayMs = Math.max(0, (this.nextTime - now) * 1000);
      const t = setTimeout(() => {
        this.timers.delete(t);
        if (gen === this.gen) this.ev.onSegmentStart(firstOf);
      }, delayMs);
      this.timers.add(t);
    }
    this.nextTime += buf.duration;
  }

  private setBusy(b: boolean) {
    if (b !== this._busy) {
      this._busy = b;
      this.ev.onBusyChange(b);
    }
  }
}
