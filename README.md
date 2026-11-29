# Voice Chat Demo

A browser app for natural two-way voice conversation with an LLM, using
OpenAI-compatible ASR, LLM and TTS endpoints, e.g. **llama.cpp** for the LLM and
**audio.cpp** for Qwen3-ASR / Qwen3-TTS.

- **Push-to-talk:** hold the mic button or <kbd>Space</kbd>, release, review/edit the transcript, then send.
- **Automatic mode:** Silero VAD runs locally in the browser (WASM) and decides when you start and stop talking. Fully hands-free.
- **Automatic dialect matching:** the AI replies in the dialect you speak (普通话, 粤语, 四川话, 北京话, 闽南语, English, 日本語, or
  dialects you add), with a matching Qwen3-TTS voice. You can also fix a single reply dialect from the top bar.
- **Barge-in:** in automatic mode, talking over the AI stops it. The LLM is told which part of its reply you actually heard.
- **Pause-tolerant turn-taking:** if you pause mid-sentence and resume before the AI has said anything, its reply is discarded and your two fragments are merged into one turn.
- **Low-latency speech:** the LLM stream is split into sentences, and each sentence goes to TTS as soon as it is complete. While one sentence plays, the next is being synthesized.
- **Streaming TTS:** audio chunks play as they arrive (audio.cpp SSE or raw PCM), scheduled gap-free with a small jitter buffer.
- **Streaming (live) ASR:** audio is sent to the ASR *while you talk*. Partial text appears on screen, and the final transcript is ready almost as soon as you stop.
- **Auto-speak or manual playback:** auto-speak can be toggled; every reply has a ▶ button.
- **Latency metrics** for each turn (ASR time, LLM first token, first audio), plus an **API request log** panel showing exact request and response bodies, which helps when wiring up backends.
- **Adapters with escape hatches:** request "styles" for known server variants, plus an *extra JSON* field per service that is deep-merged into the request. `null` removes a field.

## Quick start (no backend needed)

```bash
npm install
cp .env.example .env.local      # then point the targets at the mock (port 8090)
npm run mock                    # terminal 1: fake LLM/ASR/TTS on :8090
npm run dev                     # terminal 2: http://localhost:5173
```

The mock returns canned replies and synthetic "babble" audio. You can use it to try every UI flow.

`npm test` runs the unit tests. `npm run build` writes a static site to `dist/`.

---

## Connecting your backends

### 1. How requests are routed

The browser calls **`/proxy/llm/v1`**, **`/proxy/asr/v1`** and **`/proxy/tts/v1`** by default. The Vite dev/preview
server forwards these to the targets in `.env.local`:

```ini
LLM_TARGET=http://127.0.0.1:8080   # llama-server
ASR_TARGET=http://127.0.0.1:8081   # audiocpp_server
TTS_TARGET=http://127.0.0.1:8081   # same audio.cpp server, different model id
```

Because of the proxy, the backends need no CORS setup. You can also enter a full URL such as
`http://gpu-box:8080/v1` in **Settings**. The browser then calls the server directly, and that server must send CORS
headers. llama-server does by default; audio.cpp needs `--cors-origins "*"`.

> **Microphone access requires a secure context**: `http://localhost` or HTTPS. If you open the dev server from
> another machine (`HOST=0.0.0.0`), put it behind HTTPS (see [Deployment](#deployment)) or the mic will be blocked.

### 2. LLM: llama.cpp

```bash
llama-server -m Qwen3-8B-Q4_K_M.gguf --jinja -ngl 99 -c 8192 --port 8080
```

- `--jinja` lets the app's **Disable thinking** option (`chat_template_kwargs.enable_thinking=false`) take effect.
  Leave thinking off for voice: it adds seconds of silence before the first word. Any `<think>` text that reaches the
  app is filtered out and never spoken. `reasoning_content` deltas are ignored.
- llama-server ignores the **Model** field unless you run it in router/multi-model mode.
- The default system prompt asks for short, spoken-style replies with no markdown, in the user's language or dialect.
  Edit it in Settings → LLM.

### 3. ASR and TTS: audio.cpp

audio.cpp's `audiocpp_server` serves several models from one process. The `model` field of each request selects a
model by its config **`id`**. A starting `server.json`:

```json
{
  "host": "127.0.0.1",
  "port": 8081,
  "backend": "cuda",
  "cors_origins": "*",
  "models": [
    { "id": "qwen3-asr", "family": "qwen3_asr", "task": "asr", "mode": "offline",
      "path": "/models/Qwen3-ASR-1.7B-GGUF/qwen3-asr-1.7b-f16.gguf" },
    { "id": "qwen3-tts", "family": "qwen3_tts", "task": "tts", "mode": "offline",
      "path": "/models/Qwen3-TTS-12Hz-1.7B-CustomVoice" }
  ]
}
```

```bash
audiocpp_server --config server.json --no-ui --log
```

Then in the app:

| Setting | Value |
| --- | --- |
| ASR → API style | *OpenAI /audio/transcriptions (multipart)* |
| ASR → Model | `qwen3-asr` (the config `id`) |
| TTS → Request style | *audio.cpp — options: { instruct, language }* |
| TTS → Model | `qwen3-tts` (the config `id`) |
| TTS → Voice | e.g. `Vivian` |

Use the **Test** buttons in each Settings tab. *Test ASR* is a loopback: it synthesizes a phrase with your TTS and
sends that audio to your ASR, so one click checks both. Open **Log** to see exactly what was sent and received.

> I built the audio.cpp settings from its published docs (`app/server/api.md`, `docs/models/qwen3_tts.md`),
> but I could not test against a real server. The `family`/`task` values for Qwen3-TTS and the speaker mapping are the
> least certain parts. See the checklist below.

#### Local setup on this machine (calamansi + Vulkan)

**LLM:** `scripts/start-llm.sh` runs llama.cpp b12633 (Vulkan) with Qwen3.6-35B-A3B UD-Q4_K_XL on `:8080`
(stop: `calamansi stop llama-voice`). Loading takes ~20 s; llama-server opens its port before the model is loaded and
answers 503 until `/health` returns 200. MTP speculative decoding with 1 draft token is on by default
(`LLM_MTP_DRAFT=N` changes the draft length, `0` turns MTP off). Benchmark on the Radeon 890M, temperature 0,
25 prompts × 2 runs:

| Draft tokens | Mandarin | English | Cantonese/Sichuanese |
| --- | --- | --- | --- |
| off | 22.2 tok/s | 22.2 tok/s | 22.3 tok/s |
| **1 (default)** | **24.5 (+10%)** | **26.1 (+17%)** | **22.4 (+1%)** |
| 2 | 23.2 (+4%) | 25.1 (+13%) | 19.9 (−11%) |
| 3 (llama.cpp default) | 21.2 (−5%) | 22.0 (−1%) | 14.2 (−36%) |

First token
≈0.35–0.6 s once the system prompt is cached, ≈1.2 s on the first turn (prompt processing ≈360 tok/s).
Thinking is off server-side (`--reasoning off`).

**ASR/TTS:** `backend/audiocpp-server.json` serves `qwen3-asr`, `qwen3-asr-stream` and `qwen3-tts` (CustomVoice, streaming) on
`:8081` with audio.cpp **v0.9.6**. Start it with `scripts/start-audio.sh` (override with `AUDIOCPP_VERSION=...`).
Stop it with `calamansi stop audiocpp-voice`. The script waits until the server accepts connections, and fails
with the end of the log if audio.cpp exits during startup.

- audio.cpp picks the model format from the file extension and resolves symlinks, so the Hugging Face cache paths
  (symlinks to extension-less blobs) fail with `unsupported tensor source format`. The config therefore points at
  hardlinks in `/data/huggingface/audiocpp-models/`, which take no extra disk space.
- Streaming Qwen3-TTS needs audio.cpp ≥ v0.9.x; v0.7.0 is offline-only and rejects SSE with HTTP 500. A
  `"mode": "streaming"` entry also serves normal whole-file requests, so one TTS entry is enough.
- TTS session options `qwen3_tts.perf_mode=flash_attention` + `qwen3_tts.stream_decoder=stateful` measured on the
  Radeon 890M: first audio ≈ 0.05–0.1 s, RTF ≈ 0.70 (default settings: RTF ≈ 1.0, too slow for gap-free playback).
  The PR's `optimized` preset is named `cuda_perf` in v0.9.6; on Vulkan it was no faster.
- The **Voice** field selects the CustomVoice speaker directly; no `options.voice_id` needed.
- **Hokkien (闽南语) goes to VoxCPM2.** Open-weights Qwen3-TTS has no Hokkien: its only dialect speakers are Dylan
  (Beijing) and Eric (Sichuan), and "用闽南语说" just gets read in Mandarin. (Voices like "Roy" belong to Alibaba's
  cloud Qwen3-TTS-Flash API, not the open model.) The 闽南语 profile uses model `voxcpm2` with voice `vivian-minnan`,
  a voice preset in `backend/audiocpp-server.json` that clones `backend/voices/vivian-ref.wav` (Qwen3-TTS Vivian) and
  turns off `retry_badcase`, which streaming requires. VoxCPM2 takes the dialect as a `(闽南话)` text prefix
  (`instructions` is ignored) and streams 48 kHz PCM without saying so, so the profile sets **TTS text prefix**,
  **PCM sample rate** 48000 and a 500 ms **start-up buffer**: it generates at about real time (RTF ≈ 0.96 alone,
  1.5–2 while the LLM is still writing), and at 150 ms each reply stalled ~0.4 s early on. Measured on whole replies:
  first sound ~2–3.4 s after the LLM request and no gaps between sentences. A very long reply that keeps the LLM busy
  slows VoxCPM2 to RTF ~3 and will stall.
- Fun-CosyVoice3 also speaks Hokkien (instruct template, "请用闽南话说这句话。", 20 flow steps) and was the first
  choice, but it cannot stream in audio.cpp and costs ~2 s per request on top of ~0.6 s per second of audio. First
  sound came 5–7.5 s after the request, with gaps of up to 5 s between sentences. Its config is in git history.

- `fun-asr-nano` (Fun-ASR-Nano-2512) is loaded as a second, offline ASR. It is the better judge of whether speech is
  Hokkien: it writes Hokkien words such as 汝, where Qwen3-ASR maps Mandarin-read speech straight back to the
  original characters.
- `/v1/audio/transcriptions` returns plain `text` only, with no detected language. Dialect matching then relies on
  the LLM reading the transcript.

### 4. Qwen3 vs. other ASR/TTS families: what differs

**Qwen3-ASR**

- **Output format:** the raw model output looks like `language Chinese<asr_text>你好`. Some servers pass it through
  as-is, so the app strips the prefix automatically. Whisper-style plain text works unchanged.
- **Language / dialect:** leave it **empty**. Qwen3-ASR detects the language and Chinese dialect (Cantonese,
  Sichuanese, Wu, Minnan, …) itself. Forcing a code is optional: audio.cpp uses codes like `zh` and `yue`, while some
  Python wrappers expect names like `Chinese` or `Cantonese`.
- **Context prompt:** Qwen3-ASR accepts context text to bias recognition, such as names or jargon. The app sends it
  as `prompt` (multipart) or as a system message (chat style). Whether a given server forwards it varies.
- **Two API shapes exist:**
  - *multipart `/v1/audio/transcriptions`*: used by audio.cpp, most wrappers, and vLLM's transcription endpoint.
  - *audio inside `/v1/chat/completions`*: used when vLLM serves Qwen3-ASR as a chat model, and by Alibaba DashScope's
    `qwen3-asr-flash` in compatible mode. Switch **ASR → API style** to *chat*, and pick `input_audio` or `audio_url`.
- **Audio sent:** always 16 kHz mono 16-bit WAV.

**Qwen3-TTS.** There are three variants, which take different inputs:

| Variant | What selects the voice | How to configure it here |
| --- | --- | --- |
| **CustomVoice** (preset speakers) | speaker name + optional `instruct` (emotion, pace, dialect) | **Voice** = `Vivian`, `Serena`, `Uncle_Fu`, `Dylan` (Beijing), `Eric` (Sichuan), `Ryan`, `Aiden`, `Ono_Anna`, `Sohee`. **Instruct** = e.g. `用四川话说`, `语气轻松一点` |
| **VoiceDesign** | `instruct` *describes the voice* | Clear **Voice**. **Instruct** = e.g. `一位说粤语的年轻女性，声音温柔` |
| **Base** (voice clone) | reference audio + its transcript | **Extra body JSON**: `{"voice_ref": "voices/me.wav", "reference_text": "参考音频的文字"}` (audio.cpp server-side path), or put a preset in the server config and use **Voice** = the preset name |

Request shape by server:

- **audio.cpp:** `{model, input, voice, response_format, options: {instruct, language}}`.
- **faster-qwen3-tts, mlx-audio and most Python wrappers:** `instruct` and `language` at the top level. Choose the **Flat** style.
- **OpenAI-style:** `instructions`.

The **Request body preview** in Settings → TTS shows the exact JSON.

**Response handling:** WAV, MP3, OGG and FLAC are auto-detected from the bytes. Anything else is treated as raw
s16le PCM at the configured sample rate (Qwen3-TTS outputs 24 kHz). JSON responses with base64 audio (`audio`,
`data`, `audio.data`, `b64_json`, …) are also accepted.

### 5. Checklist for your first real connection

1. Settings → LLM → **Test LLM**. You should get `reply: hello`.
2. Settings → TTS → **Test TTS**. You should hear audio. If you get an error, open **Log** and check the response body.
3. If the CustomVoice speaker doesn't change when you change **Voice**, audio.cpp may want the speaker as a model
   option. Its CLI uses `--request-option voice_id=Vivian`. Try this TTS extra body: `{"options": {"voice_id": "Vivian"}}`.
4. If dialect/style instructions are ignored, try `{"instructions": "用四川话说"}` in the extra body. audio.cpp maps
   `instructions` → option `instruction`. Also try the **Flat** style.
5. Settings → ASR → **Test ASR** (loopback). Then try push-to-talk for real.
6. Switch to **Automatic**. If the AI interrupts itself (its voice leaking into the mic), use headphones, raise the
   **speech threshold** in Settings → Voice detection, or turn off **barge-in**.

If something doesn't fit, send me the **Log** entry (request and response). Small payload differences can usually be
fixed with the extra-JSON fields alone.

---

## Streaming

Both are set in Settings: **TTS → Streaming** and **ASR → Streaming**. audio.cpp only streams for model entries
configured with `"mode": "streaming"`, so it's simplest to add streaming entries next to the offline ones:

```json
"models": [
  { "id": "qwen3-asr",        "family": "qwen3_asr", "task": "asr", "mode": "offline",   "path": "/models/Qwen3-ASR-1.7B-GGUF/…" },
  { "id": "qwen3-asr-stream", "family": "qwen3_asr", "task": "asr", "mode": "streaming", "path": "/models/Qwen3-ASR-1.7B-GGUF/…" },
  { "id": "qwen3-tts",        "family": "qwen3_tts", "task": "tts", "mode": "streaming", "path": "/models/Qwen3-TTS-12Hz-1.7B-CustomVoice" }
]
```

### Streaming TTS (on by default: SSE)

- Request: `POST /v1/audio/speech` with `"stream_format": "sse", "response_format": "pcm"`. The response is
  `speech.audio.delta` events (`{"audio": "<base64 PCM>"}`), then `speech.audio.done`, then `[DONE]`.
  The *Raw PCM* option instead sends `"stream_format": "audio"` and reads chunked PCM.
- PCM is assumed to be **s16le mono at the configured PCM sample rate (24000)**. audio.cpp's docs don't state the
  format; Qwen3-TTS is 24 kHz. A WAV header or a `sample_rate` field in the stream overrides the assumption. If
  streamed audio sounds chipmunk-fast, slow, or like noise, check this first.
- Chunks are scheduled back-to-back on the Web Audio clock. **Jitter buffer** (default 150 ms) is how much audio is
  collected before playback starts from silence. Raise it if speech stutters.
- If the server rejects the streaming request with a 4xx (e.g. the model entry is offline), the app shows a notice
  once and uses normal requests for the rest of the session. If the server ignores `stream_format` and returns a
  whole file, that works too. Changing any TTS setting retries streaming.
- The TTS model id must be the **streaming** entry, e.g. `qwen3-tts` above.

### Live ASR (off by default)

- Set **ASR → Streaming = Live** and **Live model id** = your streaming entry (e.g. `qwen3-asr-stream`). Offline
  transcription keeps using **Model**, and the app falls back to it if a live session fails.
- audio.cpp's `POST /v1/audio/transcriptions/live` takes raw PCM over chunked transfer and streams
  `transcript.text.delta` events back while audio is still uploading. **Browsers can't send streaming uploads over
  HTTP/1.1**; audio.cpp's own docs note this. So the browser talks WebSocket to a small **relay built into the Vite
  dev/preview server** (`/proxy/asr-live` → `ASR_TARGET` + `ASR_LIVE_PATH`), and the relay holds the chunked HTTP
  request open. The code is in `server/asrLiveRelay.ts`; in production, mount the same function on any Node HTTP
  server.
- Push-to-talk streams from the moment you press. In automatic mode, streaming starts at the first speech frame and
  includes the pre-speech padding. If the VAD decides it was noise (a misfire), the session is discarded.
- Audio is sent as 16 kHz mono s16le. Delta events are read from `delta` (or `text`), and the final transcript from
  `transcript.text.done`'s `text`. audio.cpp doesn't document these field names, so check the **Log** panel if
  partials don't appear.
- **Dialect detection:** the live stream has no `language` field. If Qwen3-ASR's raw `language X<asr_text>` prefix
  comes through in the stream (it does in the mock), the language is still captured. If not, auto-dialect matching
  relies on the LLM reading the transcript text.
- audio.cpp says Qwen3-ASR's streaming mode emits *buffered* deltas, so partial text may arrive in bursts rather
  than word by word.

## Dialects

**Settings → Dialects** holds one profile per dialect. A profile links the three stages of a turn:

| Field | Used for |
| --- | --- |
| **ASR names** | Language names/codes the ASR may report for this dialect, e.g. `Cantonese, yue` |
| **LLM instruction** | How the LLM should write in this dialect, e.g. use Cantonese characters such as 嘅/咗/唔/係 |
| **TTS voice / instruct / language** | Overrides for the global TTS settings when speaking this dialect. Defaults: 四川话 → `Eric` + `用四川话说`, 北京话 → `Dylan` + `用北京话说`, 粤语 → `Vivian` + `用粤语说`, English → `Ryan` |

**Auto mode** (the default, *Auto · match my dialect* in the top bar):

1. **ASR:** the detected language is read from the response. For Qwen3-ASR it comes from the raw
   `language Cantonese<asr_text>…` prefix, or from a JSON `language` field. It appears as a tag under your message.
2. **LLM:** the system prompt gains a *dialect rules* section that lists the available tags. Each user message is
   prefixed with `(ASR: Cantonese)` when a language was detected. The model is asked to reply in the user's dialect
   and to start the reply with a tag, e.g. `[粤语]`.
3. **TTS:** the app strips the tag from the text and uses that profile's voice and instruct for the reply. If the
   model omits the tag, the app falls back to the profile matching the ASR language, then to the previous reply's
   dialect.

Choosing a specific dialect in the top bar replaces the tag protocol with a fixed instruction and voice.

**Limitations:**

- **Getting the detected language out of audio.cpp:** its basic `/v1/audio/transcriptions` returns only `text`,
  unless the Qwen3 prefix survives in it. Set **ASR → Path** to `audio/transcriptions/details`, which also returns
  `language`. Without a reported language, the LLM can still recognize dialects with distinctive written forms
  (Cantonese) from the text alone.
- **Sichuanese, Beijing and similar dialects** are usually transcribed as standard Mandarin characters. They can only
  be told apart if the ASR reports the dialect. Check what Qwen3-ASR reports for them on your setup with
  **Test ASR**, the **Log** panel, or the tag under your message, and add those names to the profile's **ASR names**.
- **Southern Min (闽南语):** Qwen3-ASR lists Minnan among its supported dialects, so recognition should work.
  Check which language name it reports (e.g. `Minnan`) and make sure it's in the profile's **ASR names**. For TTS,
  the open-weights CustomVoice speakers have no documented Minnan voice; Minnan voices exist in Alibaba's
  *hosted* qwen3-tts-flash API. The default profile uses `Vivian` + `用闽南语说` as a best effort. A TTS model that
  can't speak Minnan will read Hokkien Han characters (毋, 佇, 恁) with Mandarin pronunciation. If that happens,
  point this profile at a Minnan-capable TTS, or change the LLM instruction.
- **Cantonese TTS:** the Qwen3-TTS CustomVoice speakers are documented for Mandarin, English and other languages,
  plus the Beijing (Dylan) and Sichuan (Eric) dialects. Whether `用粤语说` produces convincing Cantonese depends on the
  model, so try it with Settings → TTS → Test TTS.
- **Model size:** small LLMs may forget the tag or write the dialect poorly. Larger Qwen3 models follow the
  protocol reliably.

## Tuning for natural conversation

- **End-of-turn silence** (Settings → Voice detection, default 700 ms) is the main turn-taking setting. Lower values
  feel snappier but cut people off mid-thought. 500–900 ms is the usual range, and Chinese speakers often need
  longer than English speakers.
- **Time to first audio** ≈ ASR + LLM first token + time to the end of the first sentence + TTS of that sentence. The
  segmenter cuts the first chunk early, at a comma once there are ~24 characters, so speech starts sooner.
- Keep replies short through the system prompt, and keep thinking disabled.
- Use the smallest TTS variant that sounds acceptable. A real-time factor below ~0.5 keeps playback gap-free.

## Deployment

`npm run build` produces a static site in `dist/`. Serve it behind a reverse proxy that also handles the
`/proxy/*` routes. Example nginx config (HTTPS is required for the microphone on non-localhost hosts):

```nginx
server {
  listen 443 ssl;
  server_name voice.example.internal;
  # ssl_certificate ...; ssl_certificate_key ...;

  root /srv/voice-chat-demo/dist;
  location / { try_files $uri /index.html; }
  location ~* \.(wasm)$ { types { application/wasm wasm; } }

  location /proxy/llm/ { proxy_pass http://127.0.0.1:8080/; proxy_buffering off; proxy_read_timeout 300s; }
  location /proxy/asr/ { proxy_pass http://127.0.0.1:8081/; client_max_body_size 50m; }
  location /proxy/tts/ { proxy_pass http://127.0.0.1:8081/; proxy_read_timeout 300s; }
}
```

`proxy_buffering off` is important for the LLM, so tokens stream instead of arriving all at once. For a quick
non-nginx option, `npm run build && npm run preview` serves `dist/` with the same proxy as dev, including the
live-ASR relay. Live ASR behind nginx needs the relay running in a Node process, plus a WebSocket `location` with
`proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection upgrade;`.

**Default settings for everyone:** in Settings, click **Export** and save the JSON as `public/config.json` (or
`dist/config.json` after a build). It is loaded as the defaults. Each user's own changes are stored in localStorage
and take precedence. *Reset to defaults* returns to `config.json`.

## Project layout

```
src/
  controller.ts        conversation orchestration: turns, barge-in, merging, metrics
  dialect.ts           dialect profiles, auto-dialect tag protocol + parser
  settings.ts          settings model, defaults, persistence
  api/llm.ts           streaming /chat/completions (SSE)
  api/asr.ts           /audio/transcriptions (multipart) or audio-in-chat
  api/tts.ts           /audio/speech; request styles + response decoding
  api/http.ts          fetch wrapper + request log
  audio/mic.ts         push-to-talk capture (AudioWorklet, pre-roll buffer)
  audio/vad.ts         Silero VAD (@ricky0123/vad-web), lazy-loaded
  audio/speech.ts      ordered synth-ahead TTS queue with gap-free streamed playback
  api/asrLive.ts       live ASR session over the WebSocket relay
server/asrLiveRelay.ts WebSocket → chunked-HTTP relay (mounted by vite.config.ts)
  lib/text.ts          <think> filter, sentence segmenter, markdown→speech, ASR cleanup
  components/          React UI
mock/server.mjs        dependency-free mock backend
scripts/copy-vad-assets.mjs  copies VAD model + onnxruntime WASM into public/vad (postinstall)
```

## Not yet implemented (natural next steps)

- **Smarter end-of-turn detection:** use a semantic turn detector, or a quick LLM check of whether the sentence
  sounds finished, instead of silence alone.
