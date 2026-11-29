import type { MicVAD } from '@ricky0123/vad-web';
import { listModels, streamChat, type ChatTurn } from './api/llm';
import { transcribe, type AsrResult } from './api/asr';
import { prefetchTtsModes, resetTtsStreaming, synthesize, synthesizeStream, ttsStreamingStatus, ttsWillStream } from './api/tts';
import { LiveTranscriber } from './api/asrLive';
import { MicCapture } from './audio/mic';
import { SpeechPipeline, type SpeechItem } from './audio/speech';
import { SentenceSegmenter, ThinkFilter, splitSentences, toSpeakable } from './lib/text';
import { resample } from './lib/wav';
import { deepMerge, parseJsonObject, saveSettings, type Settings } from './settings';
import { AUTO, DialectTagParser, asrHint, dialectSystemPrompt, findProfile } from './dialect';

/** First-segment comma split (characters) for streaming TTS; SentenceSegmenter's default is 24. */
const EARLY_FIRST_SOFT_LIMIT = 4;

export interface TurnMetrics {
  /** Audio duration of the user's utterance (s). */
  speechSec?: number;
  asrMs?: number;
  /** Time from request to first LLM token. */
  llmFirstTokenMs?: number;
  llmTotalMs?: number;
  /** Time from the end of the user's turn (send) to the first audio playing. */
  firstAudioMs?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Text actually played back to the user (auto-TTS). */
  spoken?: string;
  /** Reply was cut off by the user. */
  interrupted?: boolean;
  pending?: boolean;
  error?: string;
  metrics?: TurnMetrics;
  viaVoice?: boolean;
  /** User: language/dialect reported by ASR. */
  asrLanguage?: string;
  /** Assistant: dialect profile used for the reply (voice selection). */
  dialectId?: string;
}

export type Phase = 'idle' | 'listening' | 'recording' | 'userSpeaking' | 'transcribing' | 'thinking' | 'speaking';

export interface UiState {
  messages: ChatMessage[];
  draft: string;
  recording: boolean;
  vadActive: boolean;
  vadLoading: boolean;
  userSpeaking: boolean;
  transcribing: boolean;
  generating: boolean;
  speaking: boolean;
  speakingMsgId: string | null;
  micLevel: number;
  /** Live (streaming) ASR hypothesis while the user is talking. */
  partialTranscript: string;
  error: string | null;
}

const uid = () => Math.random().toString(36).slice(2, 10);

export class Controller {
  private state: UiState = {
    messages: [],
    draft: '',
    recording: false,
    vadActive: false,
    vadLoading: false,
    userSpeaking: false,
    transcribing: false,
    generating: false,
    speaking: false,
    speakingMsgId: null,
    micLevel: 0,
    partialTranscript: '',
    error: null,
  };
  private listeners = new Set<() => void>();
  private audioCtx?: AudioContext;
  private mic: MicCapture;
  private vad?: MicVAD;
  private speech: SpeechPipeline;
  private llmAbort?: AbortController;
  /** Serializes transcriptions so results are handled in utterance order. */
  private asrChain: Promise<unknown> = Promise.resolve();
  private asrInFlight = 0;
  /** Transcript held back because the user started speaking again. */
  private pendingVoiceText = '';
  /** Set when a barge-in discarded a reply the user never heard: next utterance continues the previous user message. */
  private mergeIntoUserId: string | null = null;
  private turnStart = 0;
  private pendingMetrics: TurnMetrics | null = null;
  /** Language detected in the most recent voice input, attached to the next user message. */
  private pendingAsrLanguage: string | undefined;
  /** Live ASR session for the utterance currently being captured (PTT or VAD). */
  private live?: LiveTranscriber;
  /** Recent VAD frames, so a live session can include audio from just before speech onset. */
  private vadRing: Float32Array[] = [];
  private liveFallbackNoticed = false;
  /** Streaming-rejection notices already shown (one per TTS model). */
  private ttsFallbackNoticed = new Set<string>();

  constructor(public settings: Settings) {
    prefetchTtsModes(settings.tts);
    this.mic = new MicCapture((rms) => this.setLevel(rms));
    this.speech = new SpeechPipeline(
      () => this.ctx(),
      async (item, signal, sink) => {
        const cfg = this.ttsConfigFor(item.dialectId);
        await synthesizeStream(cfg, item.text, this.ctx(), sink, signal);
        const rejected = ttsStreamingStatus(cfg);
        if (rejected && !this.ttsFallbackNoticed.has(rejected)) {
          this.ttsFallbackNoticed.add(rejected);
          this.set({ error: rejected });
        }
      },
      {
        onBusyChange: (busy) => this.set({ speaking: busy, ...(busy ? {} : { speakingMsgId: null }) }),
        onSegmentStart: (item) => this.onSegmentStart(item),
        onError: (e) => this.fail(e),
      },
      (item) => this.ttsConfigFor(item.dialectId).prebufferMs,
    );
  }

  // ---------- store plumbing (for React useSyncExternalStore) ----------
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };
  getState = () => this.state;
  private set(patch: Partial<UiState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
  private updateMsg(id: string, patch: Partial<ChatMessage> | ((m: ChatMessage) => Partial<ChatMessage>)) {
    this.set({
      messages: this.state.messages.map((m) => (m.id === id ? { ...m, ...(typeof patch === 'function' ? patch(m) : patch) } : m)),
    });
  }
  private msg(id: string) {
    return this.state.messages.find((m) => m.id === id);
  }
  private lastLevelEmit = 0;
  private setLevel(rms: number) {
    const now = performance.now();
    if (now - this.lastLevelEmit < 60 && rms > 0) return;
    this.lastLevelEmit = now;
    this.set({ micLevel: rms });
  }
  private fail(e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(e);
    this.set({ error: msg });
  }
  clearError() {
    this.set({ error: null });
  }

  /** Must be called from a user gesture at least once (browser autoplay policy). */
  ctx(): AudioContext {
    if (!this.audioCtx) this.audioCtx = new AudioContext();
    if (this.audioCtx.state === 'suspended') void this.audioCtx.resume();
    return this.audioCtx;
  }

  get assistantBusy() {
    return this.state.generating || this.speech.busy;
  }

  // ---------- settings ----------
  async updateSettings(next: Settings) {
    const prev = this.settings;
    this.settings = next;
    saveSettings(next);
    // Dialect profiles can pick their own TTS model, so a change there also re-checks streaming support.
    if (JSON.stringify([prev.tts, prev.dialect]) !== JSON.stringify([next.tts, next.dialect])) {
      resetTtsStreaming(); // retry streaming after config changes
      this.ttsFallbackNoticed.clear();
      prefetchTtsModes(next.tts);
    }
    if (JSON.stringify(prev.asr) !== JSON.stringify(next.asr)) this.liveFallbackNoticed = false;
    const modeChanged = prev.conversation.inputMode !== next.conversation.inputMode;
    const vadChanged = JSON.stringify(prev.vad) !== JSON.stringify(next.vad);
    if (modeChanged) {
      if (next.conversation.inputMode === 'ptt') await this.stopVad();
      else this.mic.close();
    } else if (vadChanged && this.vad) {
      if (prev.vad.model !== next.vad.model) {
        await this.stopVad();
        await this.startVad();
      } else {
        this.vad.setOptions({
          positiveSpeechThreshold: next.vad.positiveSpeechThreshold,
          negativeSpeechThreshold: next.vad.negativeSpeechThreshold,
          redemptionMs: next.vad.redemptionMs,
          minSpeechMs: next.vad.minSpeechMs,
          preSpeechPadMs: next.vad.preSpeechPadMs,
        });
      }
    }
  }

  // ---------- push-to-talk ----------
  async pttDown() {
    if (this.state.recording) return;
    this.ctx();
    if (this.assistantBusy) this.interrupt();
    this.set({ recording: true, error: null });
    try {
      if (this.liveAsr) {
        await this.mic.open();
        const live = this.startLive(this.mic.sampleRate);
        await this.mic.begin((f) => live.push(f));
      } else {
        await this.mic.begin();
      }
    } catch (e) {
      this.abortLive();
      this.set({ recording: false });
      this.fail(new Error(`Microphone unavailable: ${(e as Error).message}`));
    }
  }

  async pttUp() {
    if (!this.state.recording) return;
    const samples = await this.mic.end();
    this.set({ recording: false });
    const live = this.takeLive();
    if (samples.length < 16000 * 0.3) {
      live?.abort(); // < 300 ms: accidental tap
      this.set({ partialTranscript: '' });
      return;
    }
    const res = await this.runAsr(samples, live);
    if (res === null) return;
    const text = res.text;
    if (!text) {
      this.set({ error: 'No speech recognized.' });
      return;
    }
    if (this.settings.conversation.reviewPtt) {
      this.set({ draft: joinText(this.state.draft, text) });
    } else {
      void this.sendText(text, { viaVoice: true });
    }
  }

  pttCancel() {
    this.mic.cancel();
    this.abortLive();
    this.set({ recording: false });
  }

  // ---------- automatic (VAD) mode ----------
  async toggleVad() {
    if (this.vad || this.state.vadLoading) await this.stopVad();
    else await this.startVad();
  }

  async startVad() {
    this.ctx();
    this.set({ vadLoading: true, error: null });
    try {
      // Loaded lazily: onnxruntime + Silero are only needed for automatic mode.
      const { createVad } = await import('./audio/vad');
      this.vad = await createVad(this.settings.vad, {
        onSpeechStart: () => this.onVadOnset(),
        onSpeechRealStart: () => this.onUserSpeechStart(),
        onSpeechEnd: (audio) => this.onUserSpeechEnd(audio),
        onMisfire: () => this.onUserMisfire(),
        onLevel: (rms) => this.setLevel(rms),
        onFrame: (f) => this.onVadFrame(f),
      });
      await this.vad.start();
      this.set({ vadActive: true });
    } catch (e) {
      this.vad = undefined;
      this.fail(new Error(`Could not start voice detection: ${(e as Error).message}`));
    } finally {
      this.set({ vadLoading: false });
    }
  }

  async stopVad() {
    const v = this.vad;
    this.vad = undefined;
    this.abortLive();
    this.vadRing = [];
    this.set({ vadActive: false, userSpeaking: false, micLevel: 0 });
    if (v) await v.destroy().catch(() => {});
  }

  private ignoringSpeech() {
    // Without barge-in, the user cannot talk over the assistant: drop that audio
    // (it is also very likely to be the assistant's own voice leaking back).
    return !this.settings.conversation.bargeIn && this.assistantBusy;
  }

  private onUserSpeechStart() {
    if (this.ignoringSpeech()) return;
    this.set({ userSpeaking: true });
    if (this.assistantBusy) this.bargeIn();
  }

  // ----- live ASR plumbing -----
  private get liveAsr() {
    return this.settings.asr.stream === 'live';
  }

  private startLive(inputRate: number): LiveTranscriber {
    this.abortLive();
    this.live = new LiveTranscriber(this.settings.asr, inputRate, (t) => this.set({ partialTranscript: t }));
    return this.live;
  }

  private takeLive() {
    const l = this.live;
    this.live = undefined;
    return l;
  }

  private abortLive() {
    this.takeLive()?.abort();
    this.set({ partialTranscript: '' });
  }

  private onVadFrame(f: Float32Array) {
    if (this.live) {
      this.live.push(f);
      return;
    }
    this.vadRing.push(f);
    const maxSamples = (16000 * (this.settings.vad.preSpeechPadMs + 100)) / 1000;
    let total = this.vadRing.reduce((n, x) => n + x.length, 0);
    while (total - this.vadRing[0].length > maxSamples) total -= this.vadRing.shift()!.length;
  }

  /** First speech-positive frame: open a live session early so no audio is lost. */
  private onVadOnset() {
    if (!this.liveAsr || this.ignoringSpeech()) return;
    const live = this.startLive(16000);
    for (const f of this.vadRing) live.push(f);
    this.vadRing = [];
  }

  private onUserMisfire() {
    this.abortLive();
    this.set({ userSpeaking: false });
    // A held-back transcript was waiting for this utterance; release it.
    if (this.pendingVoiceText || this.mergeIntoUserId) void this.handleVoiceTranscript('');
  }

  private async onUserSpeechEnd(audio: Float32Array) {
    const wasSpeaking = this.state.userSpeaking;
    this.set({ userSpeaking: false });
    const live = this.takeLive();
    // Start was ignored (assistant talking, no barge-in): drop the whole utterance.
    if (!wasSpeaking) {
      live?.abort();
      return;
    }
    const res = await this.runAsr(audio, live);
    if (res === null) return;
    await this.handleVoiceTranscript(res.text);
  }

  private async handleVoiceTranscript(text: string) {
    let combined = joinText(this.pendingVoiceText, text);
    this.pendingVoiceText = '';
    // User already started another utterance (a mid-sentence pause): wait for it.
    if (this.state.userSpeaking || this.asrInFlight > 0) {
      this.pendingVoiceText = combined;
      return;
    }
    if (this.settings.conversation.reviewVad) {
      this.mergeIntoUserId = null;
      if (combined) this.set({ draft: joinText(this.state.draft, combined) });
      return;
    }
    const mergeId = this.mergeIntoUserId;
    this.mergeIntoUserId = null;
    const last = this.state.messages.at(-1);
    if (mergeId && last?.id === mergeId) {
      // The previous reply was discarded before being heard: treat this as the
      // continuation of the user's previous utterance and regenerate.
      const lang = this.takeAsrLanguage();
      if (combined) this.updateMsg(mergeId, (m) => ({ content: joinText(m.content, combined), asrLanguage: lang ?? m.asrLanguage }));
      combined = '';
      void this.runAssistantTurn();
      return;
    }
    if (combined) void this.sendText(combined, { viaVoice: true });
  }

  /**
   * Runs ASR in utterance order. With a live session, waits for its final
   * transcript (falling back to offline transcription if it fails).
   * Returns null on failure (error already shown).
   */
  private runAsr(samples: Float32Array, live?: LiveTranscriber): Promise<AsrResult | null> {
    this.asrInFlight++;
    this.set({ transcribing: true });
    const finalizing = live?.end(); // signal end of speech immediately, not after earlier jobs
    const job = this.asrChain.then(async () => {
      const t0 = performance.now();
      try {
        let res: AsrResult | undefined;
        if (finalizing) {
          try {
            res = await finalizing;
          } catch (e) {
            if (!this.liveFallbackNoticed) {
              this.liveFallbackNoticed = true;
              this.set({ error: `${(e as Error).message} — falling back to offline transcription.` });
            }
            console.warn(e);
          }
        }
        res ??= await transcribe(this.settings.asr, samples);
        this.pendingMetrics = { speechSec: +(samples.length / 16000).toFixed(2), asrMs: Math.round(performance.now() - t0) };
        if (res.text && res.language) this.pendingAsrLanguage = res.language;
        return res;
      } catch (e) {
        this.fail(e);
        return null;
      } finally {
        this.asrInFlight--;
        if (this.asrInFlight === 0) this.set({ transcribing: false, partialTranscript: '' });
      }
    });
    this.asrChain = job;
    return job;
  }

  // ---------- chat ----------
  setDraft(draft: string) {
    this.set({ draft });
  }

  sendDraft() {
    const text = this.state.draft.trim();
    if (!text) return;
    this.set({ draft: '' });
    void this.sendText(text, { viaVoice: !!this.pendingMetrics });
  }

  async sendText(text: string, opts: { viaVoice?: boolean } = {}) {
    this.ctx();
    if (this.assistantBusy) this.interrupt();
    this.mergeIntoUserId = null;
    const asrLanguage = opts.viaVoice ? this.takeAsrLanguage() : undefined;
    if (!opts.viaVoice) this.pendingAsrLanguage = undefined;
    const user: ChatMessage = { id: uid(), role: 'user', content: text, viaVoice: opts.viaVoice, asrLanguage };
    this.set({ messages: [...this.state.messages, user], error: null });
    await this.runAssistantTurn();
  }

  private takeAsrLanguage() {
    const l = this.pendingAsrLanguage;
    this.pendingAsrLanguage = undefined;
    return l;
  }

  /** Global TTS settings with the dialect profile's voice/instruct/language applied. */
  ttsConfigFor(dialectId: string | undefined): Settings['tts'] {
    const tts = this.settings.tts;
    const p = dialectId ? this.settings.dialect.profiles.find((x) => x.id === dialectId) : undefined;
    if (!p) return tts;
    return {
      ...tts,
      model: p.model || tts.model,
      voice: p.voice || tts.voice,
      instruct: p.instruct || tts.instruct,
      language: p.language || tts.language,
      textPrefix: p.textPrefix || tts.textPrefix,
      pcmSampleRate: p.pcmSampleRate || tts.pcmSampleRate,
      prebufferMs: p.prebufferMs || tts.prebufferMs,
      extraBody: mergeJsonText(tts.extraBody, p.extraBody),
    };
  }

  private buildHistory(): ChatTurn[] {
    const { systemPrompt, historyLimit } = this.settings.llm;
    const { mode, profiles } = this.settings.dialect;
    const auto = mode === AUTO && profiles.length > 0;
    let msgs = this.state.messages.filter((m) => !m.error && (m.content || m.spoken));
    if (historyLimit > 0) msgs = msgs.slice(-historyLimit);
    const turns: ChatTurn[] = msgs.map((m) => {
      if (m.role === 'user') return { role: 'user', content: auto ? asrHint(m.asrLanguage) + m.content : m.content };
      // For interrupted replies, the model should know what the user actually heard.
      let content = m.interrupted && m.spoken !== undefined ? `${m.spoken}… [interrupted by user]` : m.content;
      // Re-add the dialect tag so the model keeps following the tag protocol.
      const label = profiles.find((p) => p.id === m.dialectId)?.label;
      if (auto && label) content = `[${label}] ${content}`;
      return { role: 'assistant', content };
    });
    const system = [systemPrompt.trim(), dialectSystemPrompt(mode, profiles)].filter(Boolean).join('\n\n');
    return system ? [{ role: 'system', content: system }, ...turns] : turns;
  }

  /** Dialect to voice a reply with before (or without) an explicit tag from the LLM. */
  private fallbackDialect(): string | undefined {
    const { mode, profiles } = this.settings.dialect;
    if (mode !== AUTO) return profiles.find((p) => p.id === mode)?.id;
    const lastUser = [...this.state.messages].reverse().find((m) => m.role === 'user');
    const fromAsr = findProfile(profiles, lastUser?.asrLanguage)?.id;
    if (fromAsr) return fromAsr;
    return [...this.state.messages].reverse().find((m) => m.role === 'assistant' && m.dialectId)?.dialectId;
  }

  private async runAssistantTurn() {
    const history = this.buildHistory();
    const autoTts = this.settings.conversation.autoTts;
    const metrics: TurnMetrics = this.pendingMetrics ?? {};
    this.pendingMetrics = null;
    const auto = this.settings.dialect.mode === AUTO && this.settings.dialect.profiles.length > 0;
    let dialectId = this.fallbackDialect();
    const asst: ChatMessage = { id: uid(), role: 'assistant', content: '', pending: true, metrics, dialectId, ...(autoTts ? { spoken: '' } : {}) };
    this.set({ messages: [...this.state.messages, asst], generating: true });

    const abort = new AbortController();
    this.llmAbort = abort;
    this.turnStart = performance.now();
    const think = new ThinkFilter();
    const tagParser = auto ? new DialectTagParser() : null;
    // Created on the first visible text, when the dialect (and so the TTS model) is settled. For a streaming model
    // the first segment may end at the first comma, since its audio starts ~0.2 s after the request. An offline model
    // (e.g. CosyVoice3) pays ~1.4 s per request, so an extra early segment would add a gap; keep the default there.
    let seg: SentenceSegmenter | undefined;
    const segmenter = () =>
      (seg ??= new SentenceSegmenter(ttsWillStream(this.ttsConfigFor(dialectId)) ? { firstSoftLimit: EARLY_FIRST_SOFT_LIMIT } : {}));
    const emitVisible = (visible: string) => {
      if (!visible) return;
      this.updateMsg(asst.id, (m) => ({ content: m.content + visible }));
      if (autoTts) for (const s of segmenter().push(visible)) this.speak(s, asst.id, dialectId);
    };
    // In auto-dialect mode, the reply starts with a [tag] that picks the voice.
    const emit = (text: string) => {
      if (!tagParser) return emitVisible(text);
      const hadTag = tagParser.tag;
      const visible = tagParser.push(text);
      if (!hadTag && tagParser.tag) {
        const p = findProfile(this.settings.dialect.profiles, tagParser.tag);
        if (p) {
          dialectId = p.id;
          this.updateMsg(asst.id, { dialectId });
        }
      }
      emitVisible(visible);
    };

    try {
      for await (const delta of streamChat(this.settings.llm, history, abort.signal)) {
        if (metrics.llmFirstTokenMs === undefined) {
          metrics.llmFirstTokenMs = Math.round(performance.now() - this.turnStart);
          this.updateMsg(asst.id, { metrics: { ...metrics } });
        }
        if (abort.signal.aborted) break;
        emit(think.push(delta));
      }
      if (abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      emit(think.flush());
      if (tagParser) emitVisible(tagParser.flush());
      if (autoTts) for (const s of seg?.flush() ?? []) this.speak(s, asst.id, dialectId);
      metrics.llmTotalMs = Math.round(performance.now() - this.turnStart);
      this.updateMsg(asst.id, (m) => ({ pending: false, metrics: { ...m.metrics, ...metrics }, content: m.content.trim() }));
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        this.updateMsg(asst.id, { pending: false });
      } else {
        this.updateMsg(asst.id, { pending: false, error: (e as Error).message });
        this.fail(e);
      }
    } finally {
      if (this.llmAbort === abort) {
        this.llmAbort = undefined;
        this.set({ generating: false });
      }
    }
  }

  private speak(text: string, msgId: string, dialectId?: string) {
    const speakable = toSpeakable(text);
    if (!speakable) {
      // Still count it as "heard" so the interrupted-history text stays faithful.
      this.updateMsg(msgId, (m) => (m.spoken !== undefined ? { spoken: joinText(m.spoken, text) } : {}));
      return;
    }
    this.speech.enqueue({ text: speakable, raw: text, msgId, dialectId });
  }

  private onSegmentStart(item: SpeechItem) {
    const m = this.msg(item.msgId);
    const patch: Partial<ChatMessage> = {};
    if (m?.spoken !== undefined) patch.spoken = joinText(m.spoken, item.raw);
    if (m && m.metrics && m.metrics.firstAudioMs === undefined && this.turnStart) {
      patch.metrics = { ...m.metrics, firstAudioMs: Math.round(performance.now() - this.turnStart) };
    }
    if (Object.keys(patch).length) this.updateMsg(item.msgId, patch);
    this.set({ speakingMsgId: item.msgId });
  }

  /** Stop the assistant (generation + speech). */
  interrupt() {
    const busyMsg = this.currentAssistant();
    this.llmAbort?.abort();
    this.llmAbort = undefined;
    this.speech.stop();
    this.set({ generating: false, speaking: false, speakingMsgId: null });
    if (busyMsg && busyMsg.spoken !== undefined && busyMsg.spoken.length < busyMsg.content.length) {
      this.updateMsg(busyMsg.id, { interrupted: true, pending: false });
    }
  }

  /** User started talking over the assistant (VAD mode). */
  private bargeIn() {
    const busyMsg = this.currentAssistant();
    const unheard = busyMsg && busyMsg.spoken !== undefined && busyMsg.spoken === '';
    this.interrupt();
    if (busyMsg && unheard && !this.settings.conversation.reviewVad) {
      // Nothing was played yet: the user was probably just pausing mid-sentence.
      // Drop the reply; the next utterance will be appended to their message.
      const prevUser = this.state.messages[this.state.messages.indexOf(this.msg(busyMsg.id)!) - 1];
      this.set({ messages: this.state.messages.filter((m) => m.id !== busyMsg.id) });
      if (prevUser?.role === 'user') this.mergeIntoUserId = prevUser.id;
    }
  }

  private currentAssistant(): ChatMessage | undefined {
    if (!this.assistantBusy) return undefined;
    const id = this.state.speakingMsgId;
    if (id) return this.msg(id);
    const last = this.state.messages.at(-1);
    return last?.role === 'assistant' ? last : undefined;
  }

  /** Manual playback of a message (or stop if it's the one playing). */
  speakMessage(id: string) {
    this.ctx();
    const playingThis = this.state.speaking && this.state.speakingMsgId === id;
    this.speech.stop();
    if (playingThis) return;
    const m = this.msg(id);
    if (!m) return;
    this.set({ speakingMsgId: id });
    for (const s of splitSentences(m.content)) {
      const t = toSpeakable(s);
      if (t) this.speech.enqueue({ text: t, raw: s, msgId: id, dialectId: m.dialectId });
    }
  }

  stopSpeaking() {
    this.speech.stop();
  }

  clearChat() {
    this.interrupt();
    this.mergeIntoUserId = null;
    this.pendingVoiceText = '';
    this.set({ messages: [], draft: '', error: null });
  }

  deleteFrom(id: string) {
    this.interrupt();
    const i = this.state.messages.findIndex((m) => m.id === id);
    if (i >= 0) this.set({ messages: this.state.messages.slice(0, i) });
  }

  // ---------- diagnostics (settings "Test" buttons) ----------
  async testLlm(): Promise<string> {
    let models: string[] = [];
    try {
      models = await listModels(this.settings.llm, 'llm');
    } catch {
      /* optional endpoint */
    }
    let out = '';
    const ac = new AbortController();
    for await (const d of streamChat({ ...this.settings.llm, maxTokens: 32 }, [{ role: 'user', content: 'Reply with just the word: hello' }], ac.signal)) out += d;
    const think = new ThinkFilter();
    out = (think.push(out) + think.flush()).trim();
    return `${models.length ? `models: ${models.join(', ')}\n` : ''}reply: ${out || '(empty)'}`;
  }

  /** Synthesizes via the configured (streaming) path, playing chunks as they arrive. */
  async testTts(text: string): Promise<string> {
    const ctx = this.ctx();
    this.speech.stop();
    let next = 0;
    let chunks = 0;
    const stats = await synthesizeStream(this.settings.tts, text, ctx, (pcm, sr) => {
      chunks++;
      const b = ctx.createBuffer(1, pcm.length, sr);
      b.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);
      const src = ctx.createBufferSource();
      src.buffer = b;
      src.connect(ctx.destination);
      next = Math.max(next, ctx.currentTime + 0.05);
      src.start(next);
      next += b.duration;
    });
    const mode = stats.streamed ? `streamed (${this.settings.tts.stream}), ${chunks} chunks` : 'not streamed';
    const rejected = ttsStreamingStatus(this.settings.tts);
    const warn = rejected ? `\n${rejected}` : '';
    return `OK: ${mode} · first audio ${stats.firstChunkMs} ms · total ${stats.totalMs} ms\n${stats.seconds.toFixed(2)} s @ ${stats.sampleRate} Hz (RTF ${(stats.totalMs / 1000 / stats.seconds).toFixed(2)})${warn}`;
  }

  /** TTS → ASR loopback: synthesizes `text`, then transcribes it (live or offline, per settings). */
  async testAsr(text: string): Promise<string> {
    const buf = await synthesize({ ...this.settings.tts, stream: 'off' }, text, this.ctx());
    const samples = resample(buf.getChannelData(0), buf.sampleRate, 16000);
    if (this.liveAsr) {
      const partials: string[] = [];
      const live = new LiveTranscriber(this.settings.asr, 16000, (t) => partials.push(t));
      // Send in real time (100 ms chunks) so streaming behaviour is realistic.
      for (let i = 0; i < samples.length; i += 1600) {
        live.push(samples.subarray(i, i + 1600));
        await new Promise((r) => setTimeout(r, 100));
      }
      const t0 = performance.now();
      const out = await live.end();
      return `live: sent ${(samples.length / 16000).toFixed(1)} s of TTS audio of "${text}" in real time
partials: ${partials.length ? partials.join(' → ') : '(none)'}
final (${Math.round(performance.now() - t0)} ms after end): ${out.text || '(empty)'}
detected language: ${out.language ?? '(not reported)'}`;
    }
    const t0 = performance.now();
    const out = await transcribe(this.settings.asr, samples);
    return `sent TTS audio of "${text}"\nASR (${Math.round(performance.now() - t0)} ms): ${out.text || '(empty)'}\ndetected language: ${out.language ?? '(not reported)'}`;
  }

  dispose() {
    this.abortLive();
    this.interrupt();
    this.mic.close();
    void this.stopVad();
    void this.audioCtx?.close();
  }
}

/** Merges two JSON-object strings (profile overrides global). Invalid JSON is passed through to surface the error. */
function mergeJsonText(base: string, over: string | undefined): string {
  if (!over?.trim()) return base;
  if (!base.trim()) return over;
  try {
    return JSON.stringify(deepMerge(parseJsonObject(base, 'TTS extra body'), parseJsonObject(over, 'Dialect TTS extra body')));
  } catch {
    return over;
  }
}

/** Joins two transcript fragments, without a space between CJK characters. */
export function joinText(a: string, b: string): string {
  a = a.trim();
  b = b.trim();
  if (!a) return b;
  if (!b) return a;
  const cjk = /[　-〿㐀-鿿豈-﫿＀-￯]/;
  return cjk.test(a.at(-1)!) || cjk.test(b[0]) ? a + b : `${a} ${b}`;
}
