import { resample } from '../lib/wav';

const WORKLET = `
class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);
`;

export const MIC_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

/**
 * Microphone capture for push-to-talk. The stream stays open while PTT mode is
 * active so pressing the button starts recording instantly, and a short
 * pre-roll buffer keeps the first syllable from being clipped.
 */
export class MicCapture {
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private node?: AudioWorkletNode;
  private recording = false;
  private chunks: Float32Array[] = [];
  private preroll: Float32Array[] = [];
  private prerollLen = 0;
  private opening?: Promise<void>;
  private onFrame?: (frame: Float32Array) => void;

  constructor(
    private onLevel: (rms: number) => void = () => {},
    private prerollMs = 250,
  ) {}

  get isOpen() {
    return !!this.node;
  }

  /** Native capture rate (valid after open()). */
  get sampleRate() {
    return this.ctx?.sampleRate ?? 48000;
  }

  open(): Promise<void> {
    this.opening ??= this.doOpen().catch((e) => {
      this.opening = undefined;
      throw e;
    });
    return this.opening;
  }

  private async doOpen() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS });
    this.ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'pcm-capture');
    const maxPreroll = (this.ctx.sampleRate * this.prerollMs) / 1000;
    let levelAcc = 0;
    let levelN = 0;
    this.node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
      const frame = ev.data;
      if (this.recording) {
        this.chunks.push(frame);
        this.onFrame?.(frame);
      } else {
        this.preroll.push(frame);
        this.prerollLen += frame.length;
        while (this.prerollLen - this.preroll[0].length > maxPreroll) this.prerollLen -= this.preroll.shift()!.length;
      }
      for (let i = 0; i < frame.length; i++) levelAcc += frame[i] * frame[i];
      levelN += frame.length;
      if (levelN >= 2048) {
        this.onLevel(Math.sqrt(levelAcc / levelN));
        levelAcc = 0;
        levelN = 0;
      }
    };
    src.connect(this.node);
    // Worklet must be pulled by the graph; route to a muted gain so nothing is heard.
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    this.node.connect(mute).connect(this.ctx.destination);
  }

  /** Starts recording. `onFrame` receives the pre-roll and then each captured frame (native rate) — for live ASR. */
  async begin(onFrame?: (frame: Float32Array) => void) {
    await this.open();
    await this.ctx!.resume();
    this.chunks = [...this.preroll];
    this.onFrame = onFrame;
    if (onFrame) for (const f of this.chunks) onFrame(f);
    this.recording = true;
  }

  /** Stops recording (after a short tail) and returns 16 kHz mono samples. */
  async end(tailMs = 150): Promise<Float32Array> {
    if (!this.recording) return new Float32Array(0);
    await new Promise((r) => setTimeout(r, tailMs));
    this.recording = false;
    this.onFrame = undefined;
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const all = new Float32Array(total);
    let o = 0;
    for (const c of this.chunks) {
      all.set(c, o);
      o += c.length;
    }
    this.chunks = [];
    this.preroll = [];
    this.prerollLen = 0;
    return resample(all, this.ctx!.sampleRate, 16000);
  }

  cancel() {
    this.recording = false;
    this.onFrame = undefined;
    this.chunks = [];
  }

  close() {
    this.recording = false;
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => {});
    this.node = undefined;
    this.stream = undefined;
    this.ctx = undefined;
    this.opening = undefined;
    this.onLevel(0);
  }
}
