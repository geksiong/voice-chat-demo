/**
 * Streaming filter that removes <think>...</think> blocks emitted by reasoning
 * models (e.g. Qwen3) when the server does not already separate them out into
 * `reasoning_content`. Handles tags split across chunk boundaries.
 */
export class ThinkFilter {
  private buf = '';
  private inThink = false;
  private static OPEN = '<think>';
  private static CLOSE = '</think>';

  push(chunk: string): string {
    this.buf += chunk;
    let out = '';
    for (;;) {
      if (!this.inThink) {
        const i = this.buf.indexOf(ThinkFilter.OPEN);
        if (i >= 0) {
          out += this.buf.slice(0, i);
          this.buf = this.buf.slice(i + ThinkFilter.OPEN.length);
          this.inThink = true;
          continue;
        }
        const keep = partialSuffix(this.buf, ThinkFilter.OPEN);
        out += this.buf.slice(0, this.buf.length - keep);
        this.buf = this.buf.slice(this.buf.length - keep);
        return out;
      }
      const j = this.buf.indexOf(ThinkFilter.CLOSE);
      if (j >= 0) {
        this.buf = this.buf.slice(j + ThinkFilter.CLOSE.length).replace(/^\s+/, '');
        this.inThink = false;
        continue;
      }
      const keep = partialSuffix(this.buf, ThinkFilter.CLOSE);
      this.buf = this.buf.slice(this.buf.length - keep);
      return out;
    }
  }

  flush(): string {
    const rest = this.inThink ? '' : this.buf;
    this.buf = '';
    this.inThink = false;
    return rest;
  }
}

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function partialSuffix(s: string, tag: string): number {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) {
    if (s.endsWith(tag.slice(0, k))) return k;
  }
  return 0;
}

const HARD_END = /[。！？!?；;…\n]/;
const SOFT_END = /[，,、：:]/;
const CLOSERS = /[”’"'」』）)\]】》]/;

export interface SegmenterOptions {
  /** Minimum characters before a hard boundary (。！？) ends a segment. */
  minChars?: number;
  /** Once the buffer exceeds this, also split at soft boundaries (，,：). */
  softLimit?: number;
  /** Lower soft limit for the very first segment, to get audio out sooner. */
  firstSoftLimit?: number;
}

/**
 * Splits streamed LLM text into speakable segments (sentences) so TTS can start
 * on the first sentence while the LLM is still generating the rest.
 * Works for both CJK and Latin punctuation.
 */
export class SentenceSegmenter {
  private buf = '';
  private emitted = 0;
  private readonly minChars: number;
  private readonly softLimit: number;
  private readonly firstSoftLimit: number;

  constructor(opts: SegmenterOptions = {}) {
    this.minChars = opts.minChars ?? 4;
    this.softLimit = opts.softLimit ?? 60;
    this.firstSoftLimit = opts.firstSoftLimit ?? 24;
  }

  push(text: string): string[] {
    this.buf += text;
    const out: string[] = [];
    let start = 0;
    for (let i = 0; i < this.buf.length; i++) {
      const ch = this.buf[i];
      const len = i - start + 1;
      let boundary = false;
      if (HARD_END.test(ch)) {
        boundary = ch === '\n' || len >= this.minChars;
      } else if (ch === '.') {
        // Period counts only when followed by whitespace (avoid 3.14, e.g., URLs).
        const next = this.buf[i + 1];
        if (next === undefined) break; // wait for more text
        boundary = /\s/.test(next) && len >= this.minChars;
      } else if (SOFT_END.test(ch)) {
        const limit = this.emitted === 0 ? this.firstSoftLimit : this.softLimit;
        boundary = len >= limit;
      }
      if (boundary) {
        let end = i + 1;
        while (end < this.buf.length && (CLOSERS.test(this.buf[end]) || HARD_END.test(this.buf[end]) && this.buf[end] !== '\n')) end++;
        // A closer/punct run may continue in the next chunk; if we're at the very end, wait.
        if (end === this.buf.length && ch !== '\n') break;
        const seg = this.buf.slice(start, end).trim();
        if (seg) {
          out.push(seg);
          this.emitted++;
        }
        start = end;
        i = end - 1;
      }
    }
    this.buf = this.buf.slice(start);
    return out;
  }

  flush(): string[] {
    const seg = this.buf.trim();
    this.buf = '';
    return seg ? [seg] : [];
  }
}

/** Splits a complete text into segments (used for manual "play" of a message). */
export function splitSentences(text: string, opts?: SegmenterOptions): string[] {
  const s = new SentenceSegmenter(opts);
  return [...s.push(text + '\n'), ...s.flush()];
}

/**
 * Converts LLM output (possibly markdown) into plain text suitable for TTS.
 * Returns '' if nothing speakable remains.
 */
export function toSpeakable(text: string): string {
  let t = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(\S.*?\S|\S)\1/g, '$2')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*#|~^<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/[\p{L}\p{N}]/u.test(t)) t = '';
  return t;
}

/**
 * Normalizes ASR output. Qwen3-ASR's raw output looks like
 * "language Chinese<asr_text>你好" — some servers pass that through verbatim.
 */
export function cleanAsrText(raw: string): string {
  return parseAsrOutput(raw).text;
}

/** Splits Qwen3-ASR raw output into detected language + text. */
export function parseAsrOutput(raw: string): { text: string; language?: string } {
  const m = raw.match(/^\s*language\s+([A-Za-z][A-Za-z _-]*?)\s*<asr_text>/i);
  const language = m && !/^none$/i.test(m[1]) ? m[1] : undefined;
  const text = raw
    .replace(/^\s*language\s+[A-Za-z][A-Za-z _-]*?\s*<asr_text>/i, '')
    .replace(/<\/?asr_text>/gi, '')
    .replace(/^\s*language\s+none\s*$/i, '')
    .replace(/<\|[^|]*\|>/g, '') // stray special tokens e.g. <|zh|> from SenseVoice-style models
    .trim();
  return { text, language };
}
