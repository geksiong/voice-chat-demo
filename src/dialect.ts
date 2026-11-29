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
  /** Optional text prefix for this dialect's TTS requests (e.g. VoxCPM2's "(闽南话)"). */
  textPrefix?: string;
  /** Optional raw-PCM sample rate of this dialect's TTS model, for streams that don't say (VoxCPM2: 48000). */
  pcmSampleRate?: number;
  /** Optional start-up buffer (ms) for this dialect's TTS, for models that stream at about real time. */
  prebufferMs?: number;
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
    // Qwen3-TTS has no Hokkien (it reads the text in Mandarin), so Hokkien goes to VoxCPM2 on the same audio.cpp
    // server. "vivian-minnan" is a voice preset in backend/audiocpp-server.json: a clone of the Vivian reference clip
    // (more consistent across sentences than VoxCPM2's own voice) with retry_badcase off, which streaming requires.
    // VoxCPM2 takes its dialect as a "(闽南话)" text prefix, streams 48 kHz PCM without saying so, and runs at about
    // real time on the iGPU, so it needs a 0.5 s start-up buffer to avoid a stall early in each reply.
    // (Fun-CosyVoice3 also speaks Hokkien but cannot stream: first sound 5-7 s later and gaps between sentences.)
    model: 'voxcpm2',
    voice: 'vivian-minnan',
    instruct: '',
    language: '',
    textPrefix: '(闽南话)',
    pcmSampleRate: 48000,
    prebufferMs: 500,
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
  {
    // Ono_Anna is Qwen3-TTS's native Japanese speaker. Without the language hint her takes came out ~50% longer.
    id: 'japanese',
    label: '日本語',
    asrAliases: 'Japanese, ja, jpn, ja-JP',
    llmInstruction: '自然な話し言葉の日本語で返答してください。',
    voice: 'Ono_Anna',
    instruct: '',
    language: 'Japanese',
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
User messages may start with a note like "(ASR: Cantonese)": the language detected by speech recognition. Treat it as strong evidence, together with dialect-specific words in the text. If unsure, keep the dialect of the previous turn.${minnanCantoneseGuide(profiles)}`;
}

/**
 * Hokkien and Cantonese share many written characters (食, 未, 遮), and the ASR does not report a language, so the LLM
 * tagged short Hokkien like 你欲去佗位？ as Cantonese. Hints inside each profile's instruction did not help reliably;
 * this contrast list with examples took Hokkien tagging from 14-16/20 to 20/20 in two runs, with no change for
 * Cantonese, Mandarin or Sichuanese (Qwen3.6-35B-A3B, temperature 0.7). The examples deliberately differ from the
 * evaluation sentences. Added only when both default profiles exist, using their current labels.
 */
function minnanCantoneseGuide(profiles: DialectProfile[]): string {
  const mn = profiles.find((p) => p.id === 'minnan')?.label;
  const yue = profiles.find((p) => p.id === 'cantonese')?.label;
  if (!mn || !yue) return '';
  return `
Telling ${mn} from ${yue}: both are written with 食, 未 and other shared characters, so look for the words only one of them uses.
- ${mn} only: 欲 (want), 佗位/佗 (where), 偌济 (how much), 遮/遐 (here/there), 彼 (that), 毋 (not), 袂 (cannot), 阮 (we), 恁 (you all), 汝 (you), 伊 (he/she), 佇 (at), 知影 (know), 按怎 (how), 啥物 (what), 矣.
- ${yue} only: 咗, 嘅, 唔, 係/系, 喺, 佢, 哋, 啲, 边度 (where), 几多 (how much), 乜嘢/咩 (what), 冇, 喎, 嚟, 睇.
Examples: 汝欲食啥物？ → [${mn}]. 车站佇佗？ → [${mn}]. 这领衫偌济？ → [${mn}]. 你想食乜嘢？ → [${yue}]. 车站喺边度？ → [${yue}]. 呢件衫几多钱？ → [${yue}].
If a message has only shared words, keep the dialect of the previous turn; if there is none, prefer ${mn} when it contains 食饱未.`;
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
