import type { Settings } from '../settings';
import { deepMerge, parseJsonObject } from '../settings';
import { parseAsrOutput } from '../lib/text';
import { bytesToBase64, encodeWav } from '../lib/wav';
import { authHeaders, joinUrl, loggedFetch, requestLog, summarize } from './http';

export const ASR_SAMPLE_RATE = 16000;

export interface AsrResult {
  text: string;
  /** Detected language/dialect if the server reports it (e.g. "Cantonese"). */
  language?: string;
}

interface RawAsr {
  raw: string;
  language?: string;
}

/**
 * Transcribes 16 kHz mono float audio. Returns cleaned text ('' if nothing heard)
 * and the detected language — from a JSON `language` field or Qwen3-ASR's
 * "language X<asr_text>" prefix.
 */
export async function transcribe(cfg: Settings['asr'], samples: Float32Array, signal?: AbortSignal): Promise<AsrResult> {
  const wav = encodeWav(samples, ASR_SAMPLE_RATE);
  const r = cfg.style === 'chat' ? await viaChat(cfg, wav, signal) : await viaTranscriptions(cfg, wav, signal);
  const parsed = parseAsrOutput(r.raw);
  const language = r.language && !/^(none|unknown|auto)?$/i.test(r.language) ? r.language : parsed.language;
  return { text: parsed.text, language };
}

/** OpenAI-style multipart POST {base}/audio/transcriptions. */
async function viaTranscriptions(cfg: Settings['asr'], wav: Uint8Array, signal?: AbortSignal): Promise<RawAsr> {
  const fields: Record<string, unknown> = { model: cfg.model, response_format: 'json' };
  if (cfg.language) fields.language = cfg.language;
  if (cfg.prompt) fields.prompt = cfg.prompt;
  Object.assign(fields, parseJsonObject(cfg.extra, 'ASR extra fields'));

  const form = new FormData();
  form.append('file', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'audio.wav');
  for (const [k, v] of Object.entries(fields)) {
    if (v === null || v === undefined || v === '') continue;
    form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  }

  const { res, logId } = await loggedFetch('asr', joinUrl(cfg.baseUrl, cfg.path || 'audio/transcriptions'), {
    method: 'POST',
    headers: authHeaders(cfg.apiKey),
    body: form,
    signal,
    logBody: summarize({ ...fields, file: `audio.wav (${wav.byteLength} bytes, 16 kHz mono)` }),
  });

  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('json')) {
    const j = await res.json();
    requestLog.update(logId, { detail: summarize(j) });
    const lang = j.language ?? j.detected_language ?? j.lang;
    return { raw: String(j.text ?? j.transcript ?? j.result ?? j.output?.text ?? ''), language: typeof lang === 'string' ? lang : undefined };
  }
  const text = await res.text();
  requestLog.update(logId, { detail: text });
  return { raw: text };
}

/** Audio inside a chat completion (vLLM Qwen3-ASR, DashScope compatible-mode, omni models). */
async function viaChat(cfg: Settings['asr'], wav: Uint8Array, signal?: AbortSignal): Promise<RawAsr> {
  const b64 = bytesToBase64(wav);
  const audioPart =
    cfg.chatAudioPart === 'audio_url'
      ? { type: 'audio_url', audio_url: { url: `data:audio/wav;base64,${b64}` } }
      : { type: 'input_audio', input_audio: { data: b64, format: 'wav' } };

  const messages: unknown[] = [];
  // Qwen3-ASR takes optional context text in the system message (hot words, domain terms).
  if (cfg.prompt) messages.push({ role: 'system', content: cfg.prompt });
  messages.push({ role: 'user', content: [audioPart] });

  let body: Record<string, unknown> = { model: cfg.model, messages, stream: false, temperature: 0 };
  if (cfg.language) body.asr_options = { language: cfg.language };
  body = deepMerge(body, parseJsonObject(cfg.extra, 'ASR extra fields'));

  const { res, logId } = await loggedFetch('asr', joinUrl(cfg.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(cfg.apiKey) },
    body: JSON.stringify(body),
    signal,
    logBody: summarize(body),
  });
  const j = await res.json();
  requestLog.update(logId, { detail: summarize(j) });
  const content = j?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) return { raw: content.map((c: any) => c.text ?? '').join('') };
  return { raw: String(content ?? '') };
}
