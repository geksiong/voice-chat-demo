import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createReadStream, existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { attachAsrLiveRelay } from './server/asrLiveRelay.ts';

/**
 * Dev only: serve public/vad/* directly. onnxruntime-web dynamically imports
 * /vad/ort-wasm-simd-threaded.mjs at runtime; Vite's dev server appends ?import
 * and then refuses to serve a /public file as a module. Production builds are unaffected.
 */
function serveVadAssets(): Plugin {
  const types: Record<string, string> = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream' };
  return {
    name: 'serve-vad-assets',
    configureServer(server) {
      server.middlewares.use('/vad', (req, res, next) => {
        const rel = normalize(decodeURIComponent((req.url ?? '').split('?')[0])).replace(/^([/\\]|\.\.)+/, '');
        const file = join(process.cwd(), 'public', 'vad', rel);
        if (!rel || !existsSync(file)) return next();
        const ext = rel.slice(rel.lastIndexOf('.'));
        res.setHeader('Content-Type', types[ext] ?? 'application/octet-stream');
        createReadStream(file).pipe(res);
      });
    },
  };
}

// The dev server proxies /proxy/{llm,asr,tts}/* to your backends so the browser
// never makes cross-origin requests (no CORS setup needed on llama.cpp / audio.cpp).
// Configure targets in .env.local (see .env.example).
/** Hosts the WebSocket relay for live ASR on the dev and preview servers. */
function asrLiveRelay(target: string, endpoint: string): Plugin {
  const attach = (httpServer: unknown, log: (m: string) => void) => {
    if (httpServer) attachAsrLiveRelay(httpServer as Parameters<typeof attachAsrLiveRelay>[0], { path: '/proxy/asr-live', target, endpoint, log });
  };
  return {
    name: 'asr-live-relay',
    configureServer(server) {
      attach(server.httpServer, (m) => server.config.logger.info(m));
    },
    configurePreviewServer(server) {
      attach(server.httpServer, (m) => server.config.logger.info(m));
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const llm = env.LLM_TARGET || 'http://127.0.0.1:8080';
  const asr = env.ASR_TARGET || 'http://127.0.0.1:8081';
  const tts = env.TTS_TARGET || asr;

  const route = (prefix: string, target: string) => ({
    target,
    changeOrigin: true,
    rewrite: (p: string) => p.replace(new RegExp(`^${prefix}`), ''),
  });

  const proxy = {
    '/proxy/llm': route('/proxy/llm', llm),
    '/proxy/asr': route('/proxy/asr', asr),
    '/proxy/tts': route('/proxy/tts', tts),
  };

  return {
    plugins: [react(), serveVadAssets(), asrLiveRelay(asr, env.ASR_LIVE_PATH || '/v1/audio/transcriptions/live')],
    server: { host: env.HOST || 'localhost', port: Number(env.PORT || 5173), proxy },
    preview: { host: env.HOST || 'localhost', port: Number(env.PORT || 4173), proxy },
  };
});
