/**
 * WebSocket → chunked-HTTP relay for live (streaming) ASR.
 *
 * audio.cpp's POST /v1/audio/transcriptions/live takes raw PCM with
 * `Transfer-Encoding: chunked` and streams SSE transcript events back while
 * audio is still being uploaded. Browsers can't do that: streaming fetch()
 * uploads require HTTP/2. So the browser talks WebSocket to this relay, which
 * holds the chunked HTTP request open to the ASR server.
 *
 * Browser → relay:  binary messages = PCM chunks; text {"type":"end"} = end of audio
 * Relay → browser:  {"type":"data","chunk":"<raw SSE text>"} | {"type":"end"} |
 *                   {"type":"error","status"?:number,"message":string}
 * Query params on the WebSocket URL are forwarded to the ASR endpoint, except
 * `key`, which becomes an Authorization: Bearer header.
 */
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

export interface RelayOptions {
  /** WebSocket path served, e.g. /proxy/asr-live */
  path: string;
  /** ASR server origin, e.g. http://127.0.0.1:8081 */
  target: string;
  /** Endpoint path on the ASR server. */
  endpoint?: string;
  log?: (msg: string) => void;
}

type UpgradeServer = { on(event: 'upgrade', cb: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void): unknown };

export function attachAsrLiveRelay(server: UpgradeServer, opts: RelayOptions) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== opts.path) return; // leave other upgrades (e.g. Vite HMR) alone
    wss.handleUpgrade(req, socket, head, (ws) => relay(ws, url.searchParams, opts));
  });
  opts.log?.(`ASR live relay: ws ${opts.path} → ${opts.target}${opts.endpoint ?? '/v1/audio/transcriptions/live'}`);
}

function relay(ws: WebSocket, params: URLSearchParams, opts: RelayOptions) {
  const target = new URL(opts.target.replace(/\/+$/, '') + (opts.endpoint ?? '/v1/audio/transcriptions/live'));
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' };
  for (const [k, v] of params) {
    if (k === 'key') headers.Authorization = `Bearer ${v}`;
    else if (v !== '') target.searchParams.set(k, v);
  }

  const send = (o: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o));
  };
  let inputEnded = false;
  let responseEnded = false;

  const req = (target.protocol === 'https:' ? https : http).request(target, { method: 'POST', headers });
  req.on('response', (res) => {
    res.setEncoding('utf8');
    const status = res.statusCode ?? 0;
    if (status >= 400) {
      let body = '';
      res.on('data', (c: string) => (body += c));
      res.on('end', () => {
        responseEnded = true;
        send({ type: 'error', status, message: body.slice(0, 2000) || `HTTP ${status}` });
        ws.close();
      });
      return;
    }
    res.on('data', (chunk: string) => send({ type: 'data', chunk }));
    res.on('end', () => {
      responseEnded = true;
      send({ type: 'end' });
      ws.close();
    });
  });
  req.on('error', (e) => {
    if (responseEnded) return;
    send({ type: 'error', message: `relay → ${target.origin}: ${e.message}` });
    ws.close();
  });
  req.flushHeaders();

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (!inputEnded) req.write(data as Buffer);
      return;
    }
    try {
      const m = JSON.parse(data.toString());
      if (m.type === 'end' && !inputEnded) {
        inputEnded = true;
        req.end(); // terminating chunk = end of speech
      }
    } catch {
      /* ignore malformed control message */
    }
  });
  ws.on('close', () => {
    // Client went away before the server finished (abort / misfire).
    if (!responseEnded) req.destroy();
  });
}
