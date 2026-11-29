import { MicVAD } from '@ricky0123/vad-web';
import type { Settings } from '../settings';
import { MIC_CONSTRAINTS } from './mic';

export interface VadCallbacks {
  onSpeechStart: () => void;
  /** Speech confirmed as real (lasted at least minSpeechMs). */
  onSpeechRealStart: () => void;
  /** 16 kHz mono float samples of the whole utterance. */
  onSpeechEnd: (audio: Float32Array) => void;
  onMisfire: () => void;
  onLevel: (rms: number) => void;
  /** Every 16 kHz frame the VAD processes (used to stream audio to live ASR). */
  onFrame?: (frame: Float32Array) => void;
}

const ASSETS = `${import.meta.env.BASE_URL}vad/`;

/** Silero VAD (via @ricky0123/vad-web, running locally in WASM). */
export async function createVad(cfg: Settings['vad'], cb: VadCallbacks): Promise<MicVAD> {
  return MicVAD.new({
    model: cfg.model,
    baseAssetPath: ASSETS,
    onnxWASMBasePath: ASSETS,
    positiveSpeechThreshold: cfg.positiveSpeechThreshold,
    negativeSpeechThreshold: cfg.negativeSpeechThreshold,
    redemptionMs: cfg.redemptionMs,
    minSpeechMs: cfg.minSpeechMs,
    preSpeechPadMs: cfg.preSpeechPadMs,
    submitUserSpeechOnPause: false,
    startOnLoad: false,
    getStream: () => navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS }),
    onSpeechStart: cb.onSpeechStart,
    onSpeechRealStart: cb.onSpeechRealStart,
    onSpeechEnd: cb.onSpeechEnd,
    onVADMisfire: cb.onMisfire,
    onFrameProcessed: (_p, frame) => {
      cb.onFrame?.(frame);
      let s = 0;
      for (let i = 0; i < frame.length; i++) s += frame[i] * frame[i];
      cb.onLevel(Math.sqrt(s / frame.length));
    },
  });
}
