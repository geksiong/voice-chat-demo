/**
 * Dialect handling.
 *
 * Each profile ties together the three stages of a turn:
 *   ASR  — which detected-language names map to this dialect (Qwen3-ASR reports e.g. "Cantonese")
 *   LLM  — how to instruct the model to write in this dialect
 *   TTS  — which Qwen3-TTS CustomVoice speaker / instruct to use when speaking it
 *
 * In "auto" mode the LLM is asked to begin each reply with a tag like [粤语]
 * naming the dialect it is replying in. The tag is stripped from the text and
 * selects the TTS voice for that reply. The ASR-detected language is passed to
 * the LLM as a hint so it can match the user.
 */
export interface DialectProfile {
  id: string;
  /** Tag/label the LLM uses, e.g. 粤语. */
  label: string;
  /** Comma-separated names the ASR may report for this dialect (case-insensitive). */
  asrAliases: string;
  /** Style instruction for the LLM when replying in this dialect. */
  llmInstruction: string;
  /** TTS overrides (empty = use the global TTS setting). */
  voice: string;
  instruct: string;
  language: string;
  /** Optional TTS model override (e.g. a voice-clone Base model id on the same server). */
  model?: string;
  /** Optional JSON merged into the TTS request for this dialect (e.g. voice_ref for cloning). */
  extraBody?: string;
}

export const AUTO = 'auto';

export const DEFAULT_PROFILES: DialectProfile[] = [
  {
    id: 'mandarin',
    label: '普通话',
    asrAliases: 'Chinese, Mandarin, zh, cmn, zh-CN',
    llmInstruction: '用自然的普通话口语回复。',
    voice: 'Vivian',
    instruct: '',
    language: '',
  },
  {
    id: 'cantonese',
    label: '粤语',
    asrAliases: 'Cantonese, yue, zh-yue, zh-HK',
    llmInstruction: '用地道的粤语口语回复，并用粤语字书写（例如：嘅、咗、唔、係、喺、佢、乜嘢、点解）。',
    voice: 'Vivian',
    instruct: '用粤语说',
    language: '',
  },
  {
    id: 'sichuanese',
    label: '四川话',
    asrAliases: 'Sichuanese, Sichuan, Sichuan dialect, Southwestern Mandarin',
    llmInstruction: '用四川话口语回复，自然地使用四川方言词（例如：啥子、要得、巴适、晓得、莫得、咋个）。',
    voice: 'Eric',
    instruct: '用四川话说',
    language: '',
  },
  {
    // Southern Min / Hokkien / Taiwanese. Qwen3-ASR lists Minnan among its supported dialects.
    // The open-weights Qwen3-TTS CustomVoice speakers have no documented Minnan voice, so the
    // instruct below is a best effort — verify with Test TTS, or point TTS at a Minnan-capable model.
    id: 'minnan',
    label: '闽南语',
    asrAliases: 'Minnan, Min Nan, Southern Min, Hokkien, Taiwanese, Taiwanese Hokkien, nan, zh-min-nan',
    llmInstruction: '用闽南语（台语）口语回复，用常见的闽南语汉字书写（例如：食饱未、毋知、佇遮、恁、伊、啥物、按怎、真好势）。',
    voice: 'Vivian',
    instruct: '用闽南语说',
    language: '',
  },
  {
    id: 'beijing',
    label: '北京话',
    asrAliases: 'Beijing, Beijing dialect',
    llmInstruction: '用北京话口语回复，带儿化音和北京土话（例如：倍儿、得嘞、您呐、甭）。',
    voice: 'Dylan',
    instruct: '用北京话说',
    language: '',
  },
  {
    id: 'english',
    label: 'English',
    asrAliases: 'English, en',
    llmInstruction: 'Reply in natural, conversational English.',
    voice: 'Ryan',
    instruct: '',
    language: '',
  },
];

const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, ' ');

/** Finds a profile by id, label, or one of its ASR aliases. */
export function findProfile(profiles: DialectProfile[], name: string | undefined): DialectProfile | undefined {
  if (!name) return undefined;
  const n = norm(name);
  return (
    profiles.find((p) => norm(p.id) === n || norm(p.label) === n) ??
    profiles.find((p) => p.asrAliases.split(',').some((a) => a.trim() && norm(a) === n))
  );
}

/** System-prompt addendum for the chosen dialect mode. */
export function dialectSystemPrompt(mode: string, profiles: DialectProfile[]): string {
  if (!profiles.length) return '';
  if (mode !== AUTO) {
    const p = profiles.find((x) => x.id === mode);
    return p ? `Always reply in ${p.label}. ${p.llmInstruction}` : '';
  }
  const tags = profiles.map((p) => `[${p.label}]`).join(' ');
  const rules = profiles.map((p) => `- [${p.label}] ${p.llmInstruction}`).join('\n');
  return `Dialect rules:
Reply in the same language or dialect the user is speaking. Begin EVERY reply with exactly one tag naming the dialect of your reply, chosen from: ${tags}. The tag selects the voice and is not read aloud. After the tag, write the reply itself, following the style for that dialect:
${rules}
User messages may start with a note like "(ASR: Cantonese)": the language detected by speech recognition. Treat it as strong evidence, together with dialect-specific words in the text. If unsure, keep the dialect of the previous turn.`;
}

/** The note prepended to the latest user message in auto mode. */
export function asrHint(language: string | undefined): string {
  return language ? `(ASR: ${language}) ` : '';
}

/**
 * Streaming parser that extracts a leading [tag] / 【tag】 from LLM output.
 * Feed text chunks; returns visible text (tag removed) once the tag question is settled.
 */
export class DialectTagParser {
  private buf = '';
  private settled = false;
  tag: string | undefined;

  push(chunk: string): string {
    if (this.settled) return chunk;
    this.buf += chunk;
    const t = this.buf.replace(/^\s+/, '');
    if (!t) return '';
    if (t[0] !== '[' && t[0] !== '【') return this.settle(t);
    const m = t.match(/^[[【]([^\]】\n]{1,24})[\]】]\s*/);
    if (m) {
      this.tag = m[1].trim();
      return this.settle(t.slice(m[0].length));
    }
    // Unclosed bracket: keep waiting a little, then give up and show it as text.
    if (t.length > 26 || t.includes('\n')) return this.settle(t);
    return '';
  }

  flush(): string {
    return this.settled ? '' : this.settle(this.buf.replace(/^\s+/, ''));
  }

  private settle(rest: string): string {
    this.settled = true;
    this.buf = '';
    return rest;
  }
}
