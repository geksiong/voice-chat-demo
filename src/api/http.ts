export type ServiceKind = 'llm' | 'asr' | 'tts';

export interface RequestLogEntry {
  id: number;
  kind: ServiceKind;
  method: string;
  url: string;
  status?: number;
  ms?: number;
  /** Request body summary (audio payloads are elided). */
  request?: string;
  /** Response summary or error detail. */
  detail?: string;
  error?: boolean;
  at: number;
}

type Listener = (entries: RequestLogEntry[]) => void;

let nextId = 1;
let entries: RequestLogEntry[] = [];
const listeners = new Set<Listener>();

function emit() {
  for (const l of listeners) l(entries);
}

export const requestLog = {
  subscribe(l: Listener) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  get: () => entries,
  clear() {
    entries = [];
    emit();
  },
  update(id: number, patch: Partial<RequestLogEntry>) {
    entries = entries.map((e) => (e.id === id ? { ...e, ...patch } : e));
    emit();
  },
};

/** Adds a log entry for non-fetch traffic (e.g. the live-ASR WebSocket). Returns its id. */
export function logStart(kind: ServiceKind, method: string, url: string, request?: string): number {
  const id = nextId++;
  entries = [{ id, kind, method, url, request, at: Date.now() }, ...entries].slice(0, 100);
  emit();
  return id;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}

export function authHeaders(apiKey: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

/** Truncates long strings (base64 audio) so the log stays readable. */
export function summarize(value: unknown): string {
  const s = JSON.stringify(value, (_k, v) => (typeof v === 'string' && v.length > 200 ? `${v.slice(0, 60)}…(${v.length} chars)` : v), 2);
  return s.length > 4000 ? s.slice(0, 4000) + '…' : s;
}

/**
 * fetch() wrapper that records the request in the debug log and throws HttpError
 * with the server's error body on non-2xx responses.
 */
export async function loggedFetch(kind: ServiceKind, url: string, init: RequestInit & { logBody?: string }): Promise<{ res: Response; logId: number; t0: number }> {
  const id = nextId++;
  const t0 = performance.now();
  entries = [{ id, kind, method: init.method ?? 'GET', url, request: init.logBody, at: Date.now() }, ...entries].slice(0, 100);
  emit();
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    const aborted = (e as Error).name === 'AbortError';
    requestLog.update(id, { ms: Math.round(performance.now() - t0), detail: aborted ? 'aborted' : String(e), error: !aborted });
    if (!aborted) {
      throw new Error(`${kind.toUpperCase()} request failed (network/CORS?): ${url} — ${(e as Error).message}`);
    }
    throw e;
  }
  requestLog.update(id, { status: res.status, ms: Math.round(performance.now() - t0) });
  if (!res.ok) {
    let body = '';
    try {
      body = await res.text();
    } catch {
      /* ignore */
    }
    requestLog.update(id, { detail: body.slice(0, 2000), error: true });
    throw new HttpError(res.status, `${kind.toUpperCase()} ${res.status} ${res.statusText}: ${body.slice(0, 300) || url}`);
  }
  return { res, logId: id, t0 };
}
