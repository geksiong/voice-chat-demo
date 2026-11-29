import { useState, type ReactNode } from 'react';
import type React from 'react';
import type { Controller } from '../controller';
import { buildSpeechBody } from '../api/tts';
import { parseJsonObject, type Settings } from '../settings';
import { AUTO, DEFAULT_PROFILES, type DialectProfile } from '../dialect';

/** Qwen3-TTS-12Hz CustomVoice speakers (Dylan = Beijing dialect, Eric = Sichuan dialect). */
const QWEN_VOICES = ['Vivian', 'Serena', 'Uncle_Fu', 'Dylan', 'Eric', 'Ryan', 'Aiden', 'Ono_Anna', 'Sohee'];
const ASR_LANGS = ['zh', 'yue', 'en', 'ja', 'ko', 'Chinese', 'Cantonese', 'English'];
const TTS_LANGS = ['Chinese', 'English', 'Japanese', 'Korean', 'Auto', 'zh', 'en'];
const INSTRUCT_EXAMPLES = ['用四川话说', '用粤语，语气轻松自然', '用北京话，热情一点', 'Speak warmly and at a relaxed pace'];

type Props = {
  ctl: Controller;
  settings: Settings;
  deployDefaults: Settings;
  onSave: (s: Settings) => Promise<void>;
  onClose: () => void;
};

export function SettingsPanel({ ctl, settings, deployDefaults, onSave, onClose }: Props) {
  const [s, setS] = useState<Settings>(() => structuredClone(settings));
  const [tab, setTab] = useState<'conv' | 'dialect' | 'llm' | 'asr' | 'tts' | 'vad'>('conv');
  const [jsonError, setJsonError] = useState<string | null>(null);

  function up<K extends keyof Settings>(section: K, patch: Partial<Settings[K]>) {
    setS((prev) => ({ ...prev, [section]: { ...prev[section], ...patch } }));
  }

  const validate = (): boolean => {
    try {
      parseJsonObject(s.llm.extraBody, 'LLM extra body');
      parseJsonObject(s.asr.extra, 'ASR extra fields');
      parseJsonObject(s.tts.extraBody, 'TTS extra body');
      for (const p of s.dialect.profiles) parseJsonObject(p.extraBody ?? '', `${p.label} TTS extra JSON`);
      setJsonError(null);
      return true;
    } catch (e) {
      setJsonError((e as Error).message);
      return false;
    }
  };

  /** Applies current edits (so Test buttons use them) without closing. */
  const applyNow = async () => {
    if (!validate()) return false;
    await onSave(s);
    return true;
  };

  const save = async () => {
    if (await applyNow()) onClose();
  };

  const exportConfig = async () => {
    const json = JSON.stringify(s, null, 2);
    try {
      await navigator.clipboard.writeText(json);
      alert('Settings copied to clipboard. Save as public/config.json to make them the defaults for everyone.');
    } catch {
      prompt('Copy settings JSON:', json);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label="Settings">
        <div className="modal-head">
          <h2>Settings</h2>
          <nav className="tabs">
            {(
              [
                ['conv', 'Conversation'],
                ['dialect', 'Languages'],
                ['llm', 'LLM'],
                ['asr', 'ASR'],
                ['tts', 'TTS'],
                ['vad', 'Voice detection'],
              ] as const
            ).map(([k, label]) => (
              <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
                {label}
              </button>
            ))}
          </nav>
        </div>

        <div className="modal-body">
          {tab === 'conv' && (
            <>
              <Check label="Review push-to-talk transcript before sending" checked={s.conversation.reviewPtt} onChange={(v) => up('conversation', { reviewPtt: v })} />
              <Check label="Review transcript in automatic mode too" hint="Off = fully hands-free conversation." checked={s.conversation.reviewVad} onChange={(v) => up('conversation', { reviewVad: v })} />
              <Check label="Automatically speak replies" hint="Sentences are synthesized while the LLM is still streaming." checked={s.conversation.autoTts} onChange={(v) => up('conversation', { autoTts: v })} />
              <Check
                label="Allow barge-in (interrupt the AI by speaking)"
                hint="Automatic mode. Use headphones, or rely on browser echo cancellation, so the AI's voice doesn't interrupt itself."
                checked={s.conversation.bargeIn}
                onChange={(v) => up('conversation', { bargeIn: v })}
              />
            </>
          )}

          {tab === 'dialect' && <DialectTab s={s} setS={setS} />}

          {tab === 'llm' && (
            <>
              <EndpointFields value={s.llm} onChange={(p) => up('llm', p)} hint="llama.cpp: llama-server exposes /v1/chat/completions. Model name is mostly ignored by llama-server." />
              <Field label="System prompt">
                <textarea rows={7} value={s.llm.systemPrompt} onChange={(e) => up('llm', { systemPrompt: e.target.value })} />
              </Field>
              <div className="grid3">
                <Field label="Temperature">
                  <input type="number" step="0.1" min="0" max="2" value={s.llm.temperature} onChange={(e) => up('llm', { temperature: +e.target.value })} />
                </Field>
                <Field label="Max tokens">
                  <input type="number" min="1" value={s.llm.maxTokens} onChange={(e) => up('llm', { maxTokens: +e.target.value })} />
                </Field>
                <Field label="History (messages, 0 = all)">
                  <input type="number" min="0" value={s.llm.historyLimit} onChange={(e) => up('llm', { historyLimit: +e.target.value })} />
                </Field>
              </div>
              <Check
                label="Disable thinking (Qwen3 etc.)"
                hint='Sends chat_template_kwargs: {"enable_thinking": false}. Thinking adds seconds of latency before the first spoken word.'
                checked={s.llm.disableThinking}
                onChange={(v) => up('llm', { disableThinking: v })}
              />
              <Field label="Extra body JSON" hint='Merged into the request, e.g. {"top_p":0.8,"top_k":20} or {"chat_template_kwargs":null} to remove a field.'>
                <textarea className="mono" rows={3} value={s.llm.extraBody} onChange={(e) => up('llm', { extraBody: e.target.value })} placeholder="{}" />
              </Field>
              <TestButton label="Test LLM" run={async () => ((await applyNow()) ? ctl.testLlm() : 'Fix errors first')} />
            </>
          )}

          {tab === 'asr' && (
            <>
              <EndpointFields value={s.asr} onChange={(p) => up('asr', p)} hint="audio.cpp: model = the id in your server config (e.g. qwen3-asr)." />
              <Field label="API style">
                <select value={s.asr.style} onChange={(e) => up('asr', { style: e.target.value as Settings['asr']['style'] })}>
                  <option value="transcriptions">OpenAI /audio/transcriptions (multipart) — audio.cpp, whisper, vLLM, most servers</option>
                  <option value="chat">Audio in /chat/completions — vLLM chat-style Qwen3-ASR, DashScope compatible-mode</option>
                </select>
              </Field>
              <Field label="Streaming" hint="Live: audio is streamed to the server while you speak (via a WebSocket relay in the dev/preview server), so the transcript is ready almost as soon as you stop. Partial text is shown as you talk.">
                <select value={s.asr.stream} onChange={(e) => up('asr', { stream: e.target.value as Settings['asr']['stream'] })}>
                  <option value="off">Off — transcribe after each utterance</option>
                  <option value="live">Live — audio.cpp /v1/audio/transcriptions/live</option>
                </select>
              </Field>
              {s.asr.stream === 'live' && (
                <div className="grid2">
                  <Field label="Live model id" hint='audio.cpp needs a model entry with "mode": "streaming". Empty = same as Model.'>
                    <input value={s.asr.liveModel} onChange={(e) => up('asr', { liveModel: e.target.value })} placeholder={s.asr.model} />
                  </Field>
                  <Field label="Relay WebSocket URL" hint="Served by `npm run dev` / `npm run preview`; forwards to ASR_TARGET.">
                    <input value={s.asr.liveUrl} onChange={(e) => up('asr', { liveUrl: e.target.value })} />
                  </Field>
                </div>
              )}
              {s.asr.style === 'transcriptions' && (
                <Field label="Path" hint="Appended to the base URL. audio.cpp: audio/transcriptions/details also returns the detected language, which helps automatic dialect matching.">
                  <input list="asr-paths" value={s.asr.path} onChange={(e) => up('asr', { path: e.target.value })} />
                  <datalist id="asr-paths">
                    <option value="audio/transcriptions" />
                    <option value="audio/transcriptions/details" />
                  </datalist>
                </Field>
              )}
              {s.asr.style === 'chat' && (
                <Field label="Audio content part">
                  <select value={s.asr.chatAudioPart} onChange={(e) => up('asr', { chatAudioPart: e.target.value as Settings['asr']['chatAudioPart'] })}>
                    <option value="input_audio">input_audio (base64 + format)</option>
                    <option value="audio_url">audio_url (data: URL)</option>
                  </select>
                </Field>
              )}
              <div className="grid2">
                <Field label="Language / dialect" hint="Empty = auto-detect (recommended for Qwen3-ASR; it identifies dialects itself).">
                  <input list="asr-langs" value={s.asr.language} onChange={(e) => up('asr', { language: e.target.value })} placeholder="auto" />
                  <datalist id="asr-langs">{ASR_LANGS.map((l) => <option key={l} value={l} />)}</datalist>
                </Field>
                <Field label="Context prompt" hint="Hot words / domain terms (sent as prompt; system message in chat style).">
                  <input value={s.asr.prompt} onChange={(e) => up('asr', { prompt: e.target.value })} />
                </Field>
              </div>
              <Field label="Extra fields JSON" hint={s.asr.style === 'chat' ? 'Merged into the chat request body.' : 'Added as multipart form fields, e.g. {"temperature":0}. Use null to remove a default field.'}>
                <textarea className="mono" rows={2} value={s.asr.extra} onChange={(e) => up('asr', { extra: e.target.value })} placeholder="{}" />
              </Field>
              <TestButton label="Test ASR (TTS → ASR loopback)" input="今天天气怎么样？" run={async (t) => ((await applyNow()) ? ctl.testAsr(t) : 'Fix errors first')} />
            </>
          )}

          {tab === 'tts' && (
            <>
              <EndpointFields value={s.tts} onChange={(p) => up('tts', p)} hint="audio.cpp: model = the id in your server config (e.g. qwen3-tts)." />
              <div className="grid2">
                <Field label="Streaming" hint='audio.cpp: the model entry needs "mode": "streaming". If the server rejects streaming, the app falls back automatically.'>
                  <select value={s.tts.stream} onChange={(e) => up('tts', { stream: e.target.value as Settings['tts']['stream'] })}>
                    <option value="sse">SSE — speech.audio.delta events (audio.cpp, OpenAI)</option>
                    <option value="pcm">Raw PCM chunks (stream_format: audio)</option>
                    <option value="off">Off — whole sentence per request</option>
                  </select>
                </Field>
                <Field label={`Jitter buffer: ${s.tts.prebufferMs} ms`} hint="Audio collected before playback starts. Raise if streamed speech stutters; lower for faster start.">
                  <input type="range" min="0" max="1000" step="10" value={s.tts.prebufferMs} onChange={(e) => up('tts', { prebufferMs: +e.target.value })} />
                </Field>
              </div>
              <Field label="Request style" hint="Where instruct / language go in the JSON body.">
                <select value={s.tts.style} onChange={(e) => up('tts', { style: e.target.value as Settings['tts']['style'] })}>
                  <option value="audiocpp">audio.cpp — options: {'{'} instruct, language {'}'}</option>
                  <option value="flat">Flat — instruct, language at top level (faster-qwen3-tts, mlx-audio, …)</option>
                  <option value="openai">OpenAI — instructions</option>
                </select>
              </Field>
              <div className="grid2">
                <Field label="Voice" hint="Qwen3-TTS CustomVoice: Dylan = Beijing, Eric = Sichuan dialect. Base model: a voice-clone preset name.">
                  <input list="tts-voices" value={s.tts.voice} onChange={(e) => up('tts', { voice: e.target.value })} />
                  <datalist id="tts-voices">{QWEN_VOICES.map((v) => <option key={v} value={v} />)}</datalist>
                </Field>
                <Field label="Language" hint="Empty = let the server decide.">
                  <input list="tts-langs" value={s.tts.language} onChange={(e) => up('tts', { language: e.target.value })} />
                  <datalist id="tts-langs">{TTS_LANGS.map((v) => <option key={v} value={v} />)}</datalist>
                </Field>
              </div>
              <Field label="Instruct (style / dialect)" hint="Natural-language control for Qwen3-TTS CustomVoice / VoiceDesign, e.g. dialect, emotion, pace.">
                <input list="tts-instr" value={s.tts.instruct} onChange={(e) => up('tts', { instruct: e.target.value })} />
                <datalist id="tts-instr">{INSTRUCT_EXAMPLES.map((v) => <option key={v} value={v} />)}</datalist>
              </Field>
              <div className="grid3">
                <Field label="Response format">
                  <select value={s.tts.format} onChange={(e) => up('tts', { format: e.target.value as Settings['tts']['format'] })}>
                    <option value="wav">wav</option>
                    <option value="mp3">mp3</option>
                    <option value="pcm">pcm (raw s16le)</option>
                    <option value="json">json (base64)</option>
                  </select>
                </Field>
                <Field label="PCM sample rate">
                  <input type="number" value={s.tts.pcmSampleRate} onChange={(e) => up('tts', { pcmSampleRate: +e.target.value })} />
                </Field>
                <Field label="Speed">
                  <input type="number" step="0.1" min="0.25" max="4" value={s.tts.speed} onChange={(e) => up('tts', { speed: +e.target.value })} />
                </Field>
              </div>
              <Field label="Extra body JSON" hint='Merged into the request, e.g. {"seed":"42"} or {"options":{"temperature":0.7}}. null removes a field.'>
                <textarea className="mono" rows={2} value={s.tts.extraBody} onChange={(e) => up('tts', { extraBody: e.target.value })} placeholder="{}" />
              </Field>
              <RequestPreview s={s} />
              <TestButton label="Test TTS" input="你好！很高兴和你聊天。" run={async (t) => ((await applyNow()) ? ctl.testTts(t) : 'Fix errors first')} />
            </>
          )}

          {tab === 'vad' && (
            <>
              <p className="hint">Silero VAD runs locally in the browser. These control turn-taking in automatic mode.</p>
              <Field label={`End-of-turn silence: ${s.vad.redemptionMs} ms`} hint="How long you must pause before your turn ends. Lower = snappier, higher = fewer cut-offs mid-sentence.">
                <input type="range" min="200" max="2000" step="50" value={s.vad.redemptionMs} onChange={(e) => up('vad', { redemptionMs: +e.target.value })} />
              </Field>
              <Field label={`Speech threshold: ${s.vad.positiveSpeechThreshold.toFixed(2)}`} hint="Raise if background noise or the AI's own voice triggers detection.">
                <input
                  type="range"
                  min="0.2"
                  max="0.95"
                  step="0.05"
                  value={s.vad.positiveSpeechThreshold}
                  onChange={(e) => up('vad', { positiveSpeechThreshold: +e.target.value, negativeSpeechThreshold: Math.max(0.05, +e.target.value - 0.15) })}
                />
              </Field>
              <div className="grid3">
                <Field label="Min speech (ms)" hint="Shorter sounds are ignored.">
                  <input type="number" min="0" step="50" value={s.vad.minSpeechMs} onChange={(e) => up('vad', { minSpeechMs: +e.target.value })} />
                </Field>
                <Field label="Pre-speech pad (ms)">
                  <input type="number" min="0" step="50" value={s.vad.preSpeechPadMs} onChange={(e) => up('vad', { preSpeechPadMs: +e.target.value })} />
                </Field>
                <Field label="Model">
                  <select value={s.vad.model} onChange={(e) => up('vad', { model: e.target.value as Settings['vad']['model'] })}>
                    <option value="v5">Silero v5</option>
                    <option value="legacy">Silero legacy</option>
                  </select>
                </Field>
              </div>
            </>
          )}
        </div>

        <div className="modal-foot">
          {jsonError && <span className="err-text">{jsonError}</span>}
          <button className="ghost" onClick={() => setS(structuredClone(deployDefaults))} title="Reset all settings to defaults (not saved until you click Save)">
            Reset to defaults
          </button>
          <button className="ghost" onClick={exportConfig} title="Copy settings as JSON for public/config.json">
            Export
          </button>
          <div className="spacer" />
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" onClick={save}>
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}

function Check({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {hint && <span className="hint">{hint}</span>}
      </span>
    </label>
  );
}

function EndpointFields({ value, onChange, hint }: { value: { baseUrl: string; apiKey: string; model: string }; onChange: (p: Partial<{ baseUrl: string; apiKey: string; model: string }>) => void; hint?: string }) {
  return (
    <>
      <Field label="Base URL" hint="Up to and including /v1. /proxy/... paths go through the Vite dev-server proxy (see .env.local); a full http(s):// URL is called directly (server must allow CORS).">
        <input value={value.baseUrl} onChange={(e) => onChange({ baseUrl: e.target.value })} placeholder="http://127.0.0.1:8080/v1" />
      </Field>
      <div className="grid2">
        <Field label="Model" hint={hint}>
          <input value={value.model} onChange={(e) => onChange({ model: e.target.value })} />
        </Field>
        <Field label="API key" hint="Optional, sent as Bearer token.">
          <input type="password" value={value.apiKey} onChange={(e) => onChange({ apiKey: e.target.value })} autoComplete="off" />
        </Field>
      </div>
    </>
  );
}

function RequestPreview({ s }: { s: Settings }) {
  let text: string;
  try {
    text = JSON.stringify(buildSpeechBody(s.tts, '你好'), null, 2);
  } catch (e) {
    text = (e as Error).message;
  }
  return (
    <details className="preview">
      <summary>Request body preview</summary>
      <pre>POST {s.tts.baseUrl.replace(/\/+$/, '')}/audio/speech{'\n'}{text}</pre>
    </details>
  );
}

function TestButton({ label, run, input }: { label: string; run: (input: string) => Promise<string>; input?: string }) {
  const [text, setText] = useState(input ?? '');
  const [out, setOut] = useState<{ ok: boolean; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="test">
      <div className="test-row">
        {input !== undefined && <input value={text} onChange={(e) => setText(e.target.value)} />}
        <button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setOut(null);
            try {
              setOut({ ok: true, msg: await run(text) });
            } catch (e) {
              setOut({ ok: false, msg: (e as Error).message });
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Testing…' : label}
        </button>
      </div>
      {out && <pre className={out.ok ? 'ok' : 'bad'}>{out.msg}</pre>}
    </div>
  );
}

function DialectTab({ s, setS }: { s: Settings; setS: React.Dispatch<React.SetStateAction<Settings>> }) {
  const profiles = s.dialect.profiles;
  const setProfiles = (next: DialectProfile[]) => setS((prev) => ({ ...prev, dialect: { ...prev.dialect, profiles: next } }));
  const upd = (i: number, patch: Partial<DialectProfile>) => setProfiles(profiles.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  return (
    <>
      <p className="hint">
        Each language or dialect links ASR detection → LLM reply style → TTS voice. In <b>Auto</b> mode the LLM replies in the one you speak and
        starts its reply with a tag like <code>[粤语]</code>, which picks the voice below (the tag is not shown or spoken). The ASR&apos;s
        detected language (e.g. Qwen3-ASR&apos;s &quot;Cantonese&quot;) is passed to the LLM as a hint.
      </p>
      <Field label="Reply language">
        <select value={s.dialect.mode} onChange={(e) => setS((prev) => ({ ...prev, dialect: { ...prev.dialect, mode: e.target.value } }))}>
          <option value={AUTO}>Auto — match the user&apos;s language</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              Always {p.label}
            </option>
          ))}
        </select>
      </Field>
      {profiles.map((p, i) => (
        <div className="profile" key={i}>
          <div className="profile-head">
            <input value={p.label} onChange={(e) => upd(i, { label: e.target.value })} title="Label / tag used by the LLM" />
            <span className="hint">id: {p.id}</span>
            <div className="spacer" />
            <button className="ghost" onClick={() => setProfiles(profiles.filter((_, j) => j !== i))} title="Remove">
              ✕
            </button>
          </div>
          <Field label="ASR names" hint="Comma-separated language names/codes the ASR may report for this language.">
            <input value={p.asrAliases} onChange={(e) => upd(i, { asrAliases: e.target.value })} />
          </Field>
          <Field label="LLM instruction">
            <input value={p.llmInstruction} onChange={(e) => upd(i, { llmInstruction: e.target.value })} />
          </Field>
          <div className="grid3">
            <Field label="TTS voice">
              <input list="tts-voices" value={p.voice} onChange={(e) => upd(i, { voice: e.target.value })} placeholder="(global)" />
            </Field>
            <Field label="TTS instruct">
              <input value={p.instruct} onChange={(e) => upd(i, { instruct: e.target.value })} placeholder="(global)" />
            </Field>
            <Field label="TTS language">
              <input value={p.language} onChange={(e) => upd(i, { language: e.target.value })} placeholder="(global)" />
            </Field>
          </div>
          <div className="grid2">
            <Field label="TTS model" hint="Use a different model id for this language, e.g. a voice-clone Base model.">
              <input value={p.model ?? ''} onChange={(e) => upd(i, { model: e.target.value })} placeholder="(global)" />
            </Field>
            <Field label="TTS extra JSON" hint='e.g. {"voice_ref":"voices/minnan.wav","reference_text":"…"}'>
              <input className="mono" value={p.extraBody ?? ''} onChange={(e) => upd(i, { extraBody: e.target.value })} placeholder="{}" />
            </Field>
          </div>
          <div className="grid3">
            <Field label="TTS text prefix" hint='Prepended to each TTS request, e.g. "(闽南话)" for VoxCPM2.'>
              <input value={p.textPrefix ?? ''} onChange={(e) => upd(i, { textPrefix: e.target.value })} placeholder="(global)" />
            </Field>
            <Field label="PCM sample rate" hint="For streamed raw PCM that doesn't state its rate (VoxCPM2: 48000).">
              <input type="number" value={p.pcmSampleRate ?? ''} onChange={(e) => upd(i, { pcmSampleRate: e.target.value ? Number(e.target.value) : undefined })} placeholder="(global)" />
            </Field>
            <Field label="Start-up buffer (ms)" hint="Audio collected before playback starts; raise for models that stream at about real time.">
              <input type="number" value={p.prebufferMs ?? ''} onChange={(e) => upd(i, { prebufferMs: e.target.value ? Number(e.target.value) : undefined })} placeholder="(global)" />
            </Field>
          </div>
        </div>
      ))}
      <datalist id="tts-voices">{QWEN_VOICES.map((v) => <option key={v} value={v} />)}</datalist>
      <div className="test-row">
        <button
          onClick={() =>
            setProfiles([...profiles, { id: `custom${Date.now().toString(36)}`, label: '新语言', asrAliases: '', llmInstruction: '', voice: '', instruct: '', language: '' }])
          }
        >
          + Add language
        </button>
        <button className="ghost" onClick={() => setProfiles(structuredClone(DEFAULT_PROFILES))}>
          Restore default languages
        </button>
      </div>
    </>
  );
}
