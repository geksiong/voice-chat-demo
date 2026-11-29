import type { Settings } from '../settings';
import { deepMerge, parseJsonObject } from '../settings';
import { readSSE } from '../lib/sse';
import { authHeaders, joinUrl, loggedFetch, requestLog, summarize } from './http';

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * Streams a chat completion from an OpenAI-compatible server (llama.cpp
 * llama-server, vLLM, Ollama, OpenAI, ...). Yields content deltas.
 * `reasoning_content` deltas (llama.cpp --reasoning-format, vLLM reasoning parser)
 * are intentionally ignored — we never speak the model's thinking.
 */
export async function* streamChat(cfg: Settings['llm'], messages: ChatTurn[], signal: AbortSignal): AsyncGenerator<string> {
  let body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    stream: true,
    temperature: cfg.temperature,
    max_tokens: cfg.maxTokens,
  };
  if (cfg.disableThinking) body.chat_template_kwargs = { enable_thinking: false };
  body = deepMerge(body, parseJsonObject(cfg.extraBody, 'LLM extra body'));

  const url = joinUrl(cfg.baseUrl, 'chat/completions');
  const { res, logId, t0 } = await loggedFetch('llm', url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(cfg.apiKey) },
    body: JSON.stringify(body),
    signal,
    logBody: summarize(body),
  });

  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('text/event-stream')) {
    // Server ignored stream:true — handle a regular JSON completion.
    const j = await res.json();
    const text: string = j?.choices?.[0]?.message?.content ?? '';
    requestLog.update(logId, { detail: summarize(j) });
    if (text) yield text;
    return;
  }

  let full = '';
  let firstTokenMs: number | undefined;
  for await (const data of readSSE(res, signal)) {
    if (data === '[DONE]') break;
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j.error) throw new Error(`LLM stream error: ${j.error.message ?? JSON.stringify(j.error)}`);
    const delta: string | undefined = j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.text;
    if (delta) {
      firstTokenMs ??= Math.round(performance.now() - t0);
      full += delta;
      yield delta;
    }
  }
  // Cancelling the reader ends the stream "normally"; surface it as an abort.
  if (signal.aborted) {
    requestLog.update(logId, { detail: `aborted after ${Math.round(performance.now() - t0)} ms\n${full}` });
    throw new DOMException('Aborted', 'AbortError');
  }
  requestLog.update(logId, {
    ms: Math.round(performance.now() - t0),
    detail: `first token ${firstTokenMs ?? '-'} ms\n${full}`,
  });
}

/** Lists models from {base}/models — handy for the settings "Test" button. */
export async function listModels(cfg: { baseUrl: string; apiKey: string }, kind: 'llm' | 'asr' | 'tts'): Promise<string[]> {
  const { res, logId } = await loggedFetch(kind, joinUrl(cfg.baseUrl, 'models'), { headers: authHeaders(cfg.apiKey) });
  const j = await res.json();
  requestLog.update(logId, { detail: summarize(j) });
  const list: any[] = j?.data ?? j?.models ?? [];
  return list.map((m) => m.id ?? m.name ?? m.model).filter(Boolean);
}
