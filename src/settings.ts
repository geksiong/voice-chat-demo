import { AUTO, DEFAULT_PROFILES, type DialectProfile } from './dialect';

export type InputMode = 'ptt' | 'vad';

/**
 * How the transcription request is shaped.
 * - transcriptions: OpenAI-style multipart POST {base}/audio/transcriptions
 *   (audio.cpp, whisper.cpp-compatible servers, vLLM, OpenAI, most Qwen3-ASR wrappers)
 * - chat: audio sent inside a chat completion (vLLM serving Qwen3-ASR as a chat
 *   model, DashScope qwen3-asr-flash "compatible-mode", omni models)
 */
export type AsrStyle = 'transcriptions' | 'chat';
export type ChatAudioPart = 'input_audio' | 'audio_url';

/**
 * Where Qwen3-TTS style extras (instruct / language) go in the speech request.
 * - audiocpp: { ..., options: { instruct, language } }        (audio.cpp)
 * - flat:     { ..., instruct, language }                      (faster-qwen3-tts, mlx-audio, many wrappers)
 * - openai:   { ..., instructions }                            (OpenAI gpt-4o-mini-tts style)
 */
export type TtsStyle = 'audiocpp' | 'flat' | 'openai';
export type TtsFormat = 'wav' | 'mp3' | 'pcm' | 'json';
/**
 * TTS streaming:
 * - off: one request per sentence, played when fully synthesized
 * - sse: stream_format "sse" → speech.audio.delta events with base64 PCM (audio.cpp, OpenAI)
 * - pcm: stream_format "audio" + response_format "pcm" → raw PCM over chunked transfer
 */
export type TtsStream = 'off' | 'sse' | 'pcm';
/**
 * ASR streaming:
 * - off: transcribe the whole utterance after it ends
 * - live: stream audio while the user speaks (audio.cpp /v1/audio/transcriptions/live via the WebSocket relay)
 */
export type AsrStream = 'off' | 'live';

export interface Endpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface Settings {
  llm: Endpoint & {
    systemPrompt: string;
    temperature: number;
    maxTokens: number;
    /** Sends chat_template_kwargs.enable_thinking=false (llama.cpp / vLLM, Qwen3 models). */
    disableThinking: boolean;
    /** Number of past messages to include as context (0 = all). */
    historyLimit: number;
    /** Extra JSON merged into the request body. */
    extraBody: string;
  };
  asr: Endpoint & {
    style: AsrStyle;
    /** Path under the base URL for the transcriptions style. */
    path: string;
    chatAudioPart: ChatAudioPart;
    /** Language / dialect hint. Empty = auto-detect. */
    language: string;
    /** Context / hot-words prompt (supported by some servers). */
    prompt: string;
    /** Extra JSON: form fields (transcriptions) or body fields (chat). */
    extra: string;
    stream: AsrStream;
    /** Model id for live mode (audio.cpp needs an entry with mode "streaming"). Empty = same as model. */
    liveModel: string;
    /** WebSocket URL of the live relay. Relative paths use the page's host. */
    liveUrl: string;
  };
  tts: Endpoint & {
    style: TtsStyle;
    voice: string;
    language: string;
    instruct: string;
    /** Prepended to the text of every TTS request, e.g. VoxCPM2's "(闽南话)" style tag. */
    textPrefix: string;
    speed: number;
    format: TtsFormat;
    /** Sample rate used when the server returns raw PCM. */
    pcmSampleRate: number;
    extraBody: string;
    stream: TtsStream;
    /** Audio buffered before playback starts (absorbs network/synthesis jitter). */
    prebufferMs: number;
  };
  conversation: {
    inputMode: InputMode;
    autoTts: boolean;
    /** Review/edit transcript before sending (push-to-talk). */
    reviewPtt: boolean;
    /** Review/edit transcript before sending (automatic/VAD mode). */
    reviewVad: boolean;
    /** Allow the user to interrupt the AI by speaking (VAD mode). */
    bargeIn: boolean;
  };
  dialect: {
    /** 'auto' (match the user's dialect) or a profile id. */
    mode: string;
    profiles: DialectProfile[];
  };
  vad: {
    model: 'v5' | 'legacy';
    positiveSpeechThreshold: number;
    negativeSpeechThreshold: number;
    /** Silence (ms) before end of utterance is declared. Key knob for turn-taking. */
    redemptionMs: number;
    minSpeechMs: number;
    preSpeechPadMs: number;
  };
}

export const DEFAULT_SYSTEM_PROMPT = `You are a friendly voice assistant having a spoken conversation.
Your replies will be converted to speech, so:
- Answer conversationally and concisely, usually 1–3 short sentences.
- Never use markdown, lists, tables, code blocks, or emoji.
- Reply in the same language or dialect the user speaks (e.g. Mandarin, Cantonese, Sichuanese, English, Japanese).
- The user's words come from speech recognition and may contain errors; infer the intended meaning.
- If the user interrupts you, briefly acknowledge and follow their new direction.`;

export const DEFAULT_SETTINGS: Settings = {
  llm: {
    baseUrl: '/proxy/llm/v1',
    apiKey: '',
    model: 'default',
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    temperature: 0.7,
    maxTokens: 512,
    disableThinking: true,
    historyLimit: 20,
    extraBody: '',
  },
  asr: {
    baseUrl: '/proxy/asr/v1',
    apiKey: '',
    model: 'qwen3-asr',
    style: 'transcriptions',
    path: 'audio/transcriptions',
    chatAudioPart: 'input_audio',
    language: '',
    prompt: '',
    extra: '',
    stream: 'off',
    liveModel: '',
    liveUrl: '/proxy/asr-live',
  },
  tts: {
    baseUrl: '/proxy/tts/v1',
    apiKey: '',
    model: 'qwen3-tts',
    style: 'audiocpp',
    voice: 'Vivian',
    language: '',
    instruct: '',
    textPrefix: '',
    speed: 1,
    format: 'wav',
    pcmSampleRate: 24000,
    extraBody: '',
    stream: 'sse',
    prebufferMs: 150,
  },
  conversation: {
    inputMode: 'ptt',
    autoTts: true,
    reviewPtt: true,
    reviewVad: false,
    bargeIn: true,
  },
  dialect: {
    mode: AUTO,
    profiles: DEFAULT_PROFILES,
  },
  vad: {
    model: 'v5',
    positiveSpeechThreshold: 0.5,
    negativeSpeechThreshold: 0.35,
    redemptionMs: 700,
    minSpeechMs: 250,
    preSpeechPadMs: 300,
  },
};

const STORAGE_KEY = 'voice-chat-demo.settings.v1';

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function mergeSettings(base: Settings, over: DeepPartial<Settings> | undefined): Settings {
  if (!over) return base;
  const out = structuredClone(base) as unknown as Record<string, Record<string, unknown>>;
  for (const [section, values] of Object.entries(over)) {
    if (!(section in out) || !values || typeof values !== 'object') continue;
    for (const [k, v] of Object.entries(values)) {
      if (k in out[section] && v !== undefined) out[section][k] = v;
    }
  }
  return out as unknown as Settings;
}

/**
 * Defaults ← public/config.json (deployment-wide overrides, optional) ← localStorage.
 */
export async function loadSettings(): Promise<{ settings: Settings; deployDefaults: Settings }> {
  let deployDefaults = DEFAULT_SETTINGS;
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}config.json`, { cache: 'no-store' });
    if (res.ok && (res.headers.get('content-type') ?? '').includes('json')) {
      deployDefaults = mergeSettings(DEFAULT_SETTINGS, await res.json());
    }
  } catch {
    /* no config.json — fine */
  }
  let saved: DeepPartial<Settings> | undefined;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch {
    /* corrupt storage — ignore */
  }
  return { settings: mergeSettings(deployDefaults, saved), deployDefaults };
}

export function saveSettings(s: Settings): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
}

export function parseJsonObject(text: string, label: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {
    /* fallthrough */
  }
  throw new Error(`${label}: must be a JSON object`);
}

/** Recursively merges plain objects (extra JSON on top of generated request body). */
export function deepMerge<T extends Record<string, unknown>>(base: T, extra: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    const cur = out[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)) {
      out[k] = deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else if (v === null) {
      delete out[k]; // allows removing a generated field via extra JSON
    } else {
      out[k] = v;
    }
  }
  return out as T;
}
