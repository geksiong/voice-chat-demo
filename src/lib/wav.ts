/** Linear-interpolation resampler (adequate for speech → ASR at 16 kHz). */
export function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.floor(input.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

/** Encodes mono float samples as a 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buffer);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

export function pcm16ToFloat(bytes: Uint8Array): Float32Array {
  const n = Math.floor(bytes.byteLength / 2);
  const v = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = v.getInt16(i * 2, true) / 0x8000;
  return out;
}

export type AudioContainer = 'wav' | 'mp3' | 'ogg' | 'flac' | 'unknown';

export function sniffAudio(bytes: Uint8Array): AudioContainer {
  const s = (o: number, n: number) => String.fromCharCode(...bytes.subarray(o, o + n));
  if (bytes.length < 4) return 'unknown';
  if (s(0, 4) === 'RIFF') return 'wav';
  if (s(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'mp3';
  if (s(0, 4) === 'OggS') return 'ogg';
  if (s(0, 4) === 'fLaC') return 'flac';
  return 'unknown';
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^,]*,/, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Float [-1,1] → little-endian 16-bit PCM bytes. */
export function floatToS16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

/**
 * Linear resampler for a continuous stream processed in chunks
 * (keeps phase and the previous sample across chunk boundaries).
 */
export class StreamResampler {
  private pos = 0;
  private last = 0;
  constructor(
    private from: number,
    private to: number,
  ) {}

  process(input: Float32Array): Float32Array {
    if (this.from === this.to || input.length === 0) return input;
    const ratio = this.from / this.to;
    const out: number[] = [];
    let p = this.pos;
    // p is relative to input[0]; p in [-1, 0) interpolates from the previous chunk's last sample.
    while (p < input.length - 1) {
      const i0 = Math.floor(p);
      const frac = p - i0;
      const a = i0 < 0 ? this.last : input[i0];
      const b = input[i0 + 1];
      out.push(a + (b - a) * frac);
      p += ratio;
    }
    this.pos = p - input.length;
    this.last = input[input.length - 1];
    return Float32Array.from(out);
  }
}

export interface WavInfo {
  sampleRate: number;
  bitsPerSample: number;
  channels: number;
  format: number; // 1 = PCM int, 3 = IEEE float
  dataOffset: number;
}

/** Parses a RIFF/WAVE header (tolerates streamed WAVs with bogus size fields). */
export function parseWavHeader(bytes: Uint8Array): WavInfo | null {
  if (bytes.length < 12 || sniffAudio(bytes) !== 'wav') return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 12;
  let info: Partial<WavInfo> = {};
  while (off + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(off, off + 4));
    const size = v.getUint32(off + 4, true);
    if (id === 'fmt ' && off + 24 <= bytes.length) {
      info = { format: v.getUint16(off + 8, true), channels: v.getUint16(off + 10, true), sampleRate: v.getUint32(off + 12, true), bitsPerSample: v.getUint16(off + 22, true) };
    } else if (id === 'data') {
      return info.sampleRate ? ({ ...info, dataOffset: off + 8 } as WavInfo) : null;
    }
    off += 8 + size + (size & 1);
  }
  return null;
}
