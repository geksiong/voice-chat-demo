// Copies the Silero VAD model, its AudioWorklet and the onnxruntime-web WASM
// files into public/vad so the app works fully offline (no CDN needed).
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const out = 'public/vad';
mkdirSync(out, { recursive: true });

const vadDist = 'node_modules/@ricky0123/vad-web/dist';
const ortDist = 'node_modules/onnxruntime-web/dist';
if (!existsSync(vadDist) || !existsSync(ortDist)) {
  console.warn('[copy-vad-assets] vad-web / onnxruntime-web not installed yet, skipping');
  process.exit(0);
}
for (const f of ['vad.worklet.bundle.min.js', 'silero_vad_legacy.onnx', 'silero_vad_v5.onnx']) {
  cpSync(join(vadDist, f), join(out, f));
}
for (const f of readdirSync(ortDist)) {
  if (/^ort-wasm-simd-threaded\.(wasm|mjs)$/.test(f)) cpSync(join(ortDist, f), join(out, f));
}
console.log('[copy-vad-assets] copied VAD + onnxruntime assets to', out);
