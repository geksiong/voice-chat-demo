/** Yields the `data:` payload of each Server-Sent Event in a fetch Response body. */
export async function* readSSE(res: Response, signal?: AbortSignal): AsyncGenerator<string> {
  if (!res.body) throw new Error('Response has no body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener('abort', onAbort);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
        const data = parseEvent(raw);
        if (data !== null) yield data;
      }
    }
    buf += decoder.decode();
    if (buf.trim()) {
      const data = parseEvent(buf);
      if (data !== null) yield data;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* pending read after cancel */ }
  }
}

function parseEvent(raw: string): string | null {
  const lines = raw.split(/\r?\n/);
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  return data.length ? data.join('\n') : null;
}

/** Incremental SSE parser for text that arrives in arbitrary pieces (e.g. over a WebSocket). */
export function createSseParser(onData: (data: string) => void) {
  let buf = '';
  return (text: string) => {
    buf += text;
    let idx: number;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
      const data = parseEvent(raw);
      if (data !== null) onData(data);
    }
  };
}
