// Minimal mock of llama.cpp + audio.cpp OpenAI-style endpoints, for trying the UI
// without real backends.   node mock/server.mjs [port]   (default 8090)
//
//   POST /v1/chat/completions     streamed canned reply (or ASR transcript if audio is attached)
//   POST /v1/audio/transcriptions multipart; returns a canned transcript in Qwen3-ASR raw format
//   POST /v1/audio/speech         returns a synthetic "babble" WAV/PCM/JSON whose length follows the text;
//                                 stream_format "sse" | "audio" streams 80 ms PCM chunks
//   POST /v1/audio/transcriptions/live  chunked PCM in, SSE transcript deltas out (while uploading)
//   GET  /v1/models, /health
import http from 'node:http';

const port = Number(process.argv[2] || process.env.MOCK_PORT || 8090);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const hasCjk = (s) => /[㐀-鿿]/.test(s);

// Dialect-aware replies: follows the app's "[tag] reply" protocol when the system prompt asks for it.
const DIALECT_REPLIES = {
  Cantonese: ['粤语', '我食咗饭啦，多谢关心！你呢？今日想倾啲乜嘢呀？'],
  Minnan: ['闽南语', '我食饱矣，多谢！你今仔日欲创啥物？'],
  Sichuanese: ['四川话', '要得嘛！今天天气巴适得很，你想去哪儿耍嘛？'],
  English: ['English', "I'm doing great, thanks for asking! What would you like to talk about today?"],
  Chinese: ['普通话', '今天天气挺好的，阳光明媚。你有什么打算吗？'],
};

function dialectReply(system, userText) {
  if (!system.includes('Dialect rules')) return null;
  const hint = userText.match(/^\(ASR: ([^)]+)\)/)?.[1];
  let key = hint && DIALECT_REPLIES[hint] ? hint : null;
  if (!key) key = /[嘅咗唔係喺佢乜]/.test(userText) ? 'Cantonese' : hasCjk(userText) ? 'Chinese' : 'English';
  const [tag, text] = DIALECT_REPLIES[key];
  return `[${tag}] ${text}`;
}

function replyFor(userText) {
  if (hasCjk(userText)) {
    return `你刚才说的是：“${userText.slice(0, 40)}”。这是模拟服务器的回复，用来测试界面和语音流程。真正的模型接上以后，回答会自然得多！你还想聊点什么？`;
  }
  return `You said: "${userText.slice(0, 60)}". This is the mock server talking, so the reply is canned. Once your real model is connected, the conversation will be much more natural. What else would you like to try?`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => c.text ?? '').join('');
  return '';
}

async function chat(req, res) {
  const body = JSON.parse((await readBody(req)).toString() || '{}');
  const msgs = body.messages ?? [];
  const last = msgs.at(-1) ?? {};
  const hasAudio = Array.isArray(last.content) && last.content.some((c) => c.type === 'input_audio' || c.type === 'audio_url');
  const id = 'mock-' + Date.now();

  if (hasAudio) {
    await sleep(250);
    return json(res, { id, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'language Chinese<asr_text>（模拟）今天天气怎么样？' }, finish_reason: 'stop' }] });
  }

  const system = textOf(msgs.find((m) => m.role === 'system')?.content ?? '');
  const reply = dialectReply(system, textOf(last.content)) ?? replyFor(textOf(last.content));
  const thinking = body.chat_template_kwargs?.enable_thinking !== false;
  if (!body.stream) {
    await sleep(300);
    return json(res, { id, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] });
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  let closed = false;
  req.on('close', () => (closed = true));
  res.on('close', () => (closed = true));
  const send = (delta) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  await sleep(200); // prompt processing
  if (thinking) {
    // llama.cpp with --reasoning-format puts thinking in reasoning_content; the app ignores it.
    for (const w of 'Let me think about how to reply briefly.'.split(' ')) {
      if (closed) return;
      send({ reasoning_content: w + ' ' });
      await sleep(25);
    }
  }
  const step = hasCjk(reply) ? 2 : 4;
  for (let i = 0; i < reply.length && !closed; i += step) {
    send({ content: reply.slice(i, i + step) });
    await sleep(35);
  }
  if (closed) return;
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

// Cycles through languages so the auto-dialect flow can be exercised.
const ASR_SAMPLES = [
  ['Chinese', '今天天气怎么样？'],
  ['Cantonese', '你食咗饭未呀？'],
  ['English', 'How are you doing today?'],
  ['Minnan', '你食饱未？'],
];
let asrCount = 0;

async function transcriptions(req, res) {
  const buf = await readBody(req);
  const riff = buf.indexOf('RIFF');
  const dataLen = riff >= 0 ? buf.readUInt32LE(riff + 40) : 0;
  const secs = (dataLen / 32000).toFixed(1);
  const fields = Object.fromEntries([...buf.toString('latin1').matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)\r\n/g)].map((m) => [m[1], m[2]]));
  await sleep(150 + dataLen / 32000 * 50);
  console.log(`[asr] ${secs}s audio, fields: ${JSON.stringify(fields)}`);
  const [lang, text] = ASR_SAMPLES[asrCount++ % ASR_SAMPLES.length];
  json(res, { text: `language ${lang}<asr_text>${text}`, timing: { total_ms: 200 } });
}

function babble(text, sampleRate) {
  const units = [...text].reduce((n, ch) => n + (hasCjk(ch) ? 1 : /[a-z0-9]/i.test(ch) ? 0.4 : 0.6), 0);
  const secs = Math.max(0.4, units * 0.16);
  const n = Math.floor(secs * sampleRate);
  const pcm = Buffer.alloc(n * 2);
  const sylLen = Math.floor(sampleRate * 0.16);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const syl = Math.floor(i / sylLen);
    const pos = (i % sylLen) / sylLen;
    const f = 160 + ((syl * 37) % 90) + 30 * Math.sin(pos * Math.PI);
    phase += (2 * Math.PI * f) / sampleRate;
    const env = Math.sin(Math.PI * pos) ** 0.6;
    const v = env * 0.25 * (Math.sin(phase) + 0.4 * Math.sin(2 * phase) + 0.2 * Math.sin(3 * phase)) / 1.6;
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return pcm;
}

function wav(pcm, sampleRate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

async function speech(req, res) {
  const body = JSON.parse((await readBody(req)).toString() || '{}');
  const sr = 24000;
  const text = String(body.input ?? '');
  console.log(`[tts] voice=${body.voice ?? '-'} fmt=${body.response_format ?? 'wav'} options=${JSON.stringify(body.options ?? {})} instruct=${body.instruct ?? body.instructions ?? '-'} :: ${text}`);
  const pcm = babble(text, sr);
  if (body.stream_format === 'sse' || body.stream_format === 'audio') return streamSpeech(req, res, body, pcm, sr);
  await sleep(120 + text.length * 8);
  if (res.destroyed) return; // client aborted
  switch (body.response_format) {
    case 'pcm':
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      return res.end(pcm);
    case 'json':
      return json(res, { audio: wav(pcm, sr).toString('base64'), sample_rate: sr });
    default:
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      return res.end(wav(pcm, sr));
  }
}

// Streaming TTS, audio.cpp/OpenAI style: 80 ms s16le chunks, first after ~100 ms, then at RTF ~0.3.
async function streamSpeech(req, res, body, pcm, sr) {
  const sse = body.stream_format === 'sse';
  res.writeHead(200, sse ? { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } : { 'Content-Type': 'audio/pcm' });
  const step = Math.round(sr * 0.08) * 2;
  await sleep(100);
  let n = 0;
  for (let off = 0; off < pcm.length; off += step) {
    if (res.destroyed) return console.log('[tts] stream aborted by client');
    const chunk = pcm.subarray(off, off + step);
    if (sse) res.write(`data: ${JSON.stringify({ type: 'speech.audio.delta', audio: chunk.toString('base64') })}\n\n`);
    else res.write(chunk);
    n++;
    await sleep(24);
  }
  if (sse) res.write(`data: ${JSON.stringify({ type: 'speech.audio.done', timing: { chunks: n } })}\n\ndata: [DONE]\n\n`);
  res.end();
}

// Live ASR: chunked PCM in, SSE out; reveals a character per ~0.3 s of audio received.
async function liveTranscription(req, res, url) {
  const sr = Number(url.searchParams.get('sample_rate') || 16000);
  const [lang, text] = ASR_SAMPLES[asrCount++ % ASR_SAMPLES.length];
  const raw = `language ${lang}<asr_text>${text}`;
  const prefixLen = raw.indexOf('>') + 1;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const send = (o) => !res.destroyed && res.write(`data: ${JSON.stringify(o)}\n\n`);
  let bytes = 0;
  let sent = 0; // characters of `raw` emitted
  const emitUpTo = (n) => {
    if (n > sent) {
      send({ type: 'transcript.text.delta', delta: raw.slice(sent, n) });
      sent = n;
    }
  };
  req.on('data', (c) => {
    bytes += c.length;
    const secs = bytes / 2 / sr;
    // Qwen3-style: language prefix first, then text, buffered (~0.3 s per char)
    if (secs > 0.6) emitUpTo(Math.min(raw.length - 1, prefixLen + Math.floor((secs - 0.6) / 0.3)));
  });
  req.on('end', async () => {
    await sleep(80);
    emitUpTo(raw.length);
    send({ type: 'transcript.text.done', text: raw });
    if (!res.destroyed) res.end('data: [DONE]\n\n');
    console.log(`[asr-live] ${(bytes / 2 / sr).toFixed(1)}s audio @ ${sr} Hz, model=${url.searchParams.get('model')} → ${raw}`);
  });
  req.on('aborted', () => console.log('[asr-live] client aborted'));
}

http
  .createServer(async (req, res) => {
    cors(res);
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://x');
    const path = url.pathname.replace(/\/+$/, '');
    try {
      if (path === '/health') return json(res, { status: 'ok', mock: true });
      if (path === '/v1/models') return json(res, { object: 'list', data: [{ id: 'mock-llm' }, { id: 'qwen3-asr' }, { id: 'qwen3-tts' }] });
      if (req.method === 'POST' && path === '/v1/chat/completions') return await chat(req, res);
      if (req.method === 'POST' && path === '/v1/audio/transcriptions/live') return await liveTranscription(req, res, url);
      if (req.method === 'POST' && path === '/v1/audio/transcriptions') return await transcriptions(req, res);
      if (req.method === 'POST' && path === '/v1/audio/speech') return await speech(req, res);
      json(res, { error: { message: `mock: no route ${req.method} ${path}` } }, 404);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) json(res, { error: { message: String(e) } }, 500);
    }
  })
  .listen(port, () => console.log(`mock backend on http://127.0.0.1:${port}  (LLM + ASR + TTS)`));
