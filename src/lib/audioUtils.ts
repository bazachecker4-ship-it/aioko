// Manual 16-bit PCM little-endian encoding/decoding for Gemini Live API
// Input: 16kHz PCM; Output: 24kHz PCM

let scratchPcm16 = new Int16Array(4096);

export function float32ToPcm16Buffer(float32: Float32Array): Int16Array {
  const n = float32.length;
  const pcm16 = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const s = float32[i];
    const clamped = s > 1 ? 1 : s < -1 ? -1 : s;
    pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return pcm16;
}

export function float32ToPcm16Base64(float32: Float32Array): string {
  const n = float32.length;
  if (n > scratchPcm16.length) {
    scratchPcm16 = new Int16Array(Math.min(Math.max(n, scratchPcm16.length * 2), 65536));
  }
  const pcm16 = n <= scratchPcm16.length ? scratchPcm16.subarray(0, n) : new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const s = float32[i];
    const clamped = s > 1 ? 1 : s < -1 ? -1 : s;
    pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  const bytes = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  let binary = "";
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    binary += String.fromCharCode.apply(null, sub as unknown as number[]);
  }
  return btoa(binary);
}

export function pcm16Base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const samples = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const float32 = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    float32[i] = view.getInt16(i * 2, true) / 32768;
  }
  return float32;
}

export function releaseAudioScratchBuffers(): void {
  if (scratchPcm16.length > 4096) {
    scratchPcm16 = new Int16Array(4096);
  }
}

/**
 * Zero-allocation downsampler writing directly into `target` starting at `targetOffset`.
 * Returns number of samples written (never exceeds `target.length - targetOffset`).
 */
export function downsampleInto(
  buffer: Float32Array,
  inputSampleRate: number,
  target: Float32Array,
  targetOffset: number
): number {
  const available = target.length - targetOffset;
  if (available <= 0 || buffer.length === 0) return 0;

  if (inputSampleRate === 16000) {
    const count = Math.min(buffer.length, available);
    target.set(count === buffer.length ? buffer : buffer.subarray(0, count), targetOffset);
    return count;
  }

  const ratio = inputSampleRate / 16000;
  const outLength = Math.min(available, Math.max(1, Math.round(buffer.length / ratio)));
  let offsetBuffer = 0;
  for (let outIdx = 0; outIdx < outLength; outIdx++) {
    const nextOffsetBuffer = Math.round((outIdx + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
      accum += buffer[i];
      count++;
    }
    target[targetOffset + outIdx] = count > 0 ? accum / count : 0;
    offsetBuffer = nextOffsetBuffer;
  }
  return outLength;
}

// Downsample Float32 audio buffer when browser ignores requested 16kHz AudioContext rate
export function downsampleTo16kHz(
  buffer: Float32Array,
  inputSampleRate: number
): Float32Array {
  if (inputSampleRate === 16000) return buffer;
  const ratio = inputSampleRate / 16000;
  const outLength = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(outLength);
  downsampleInto(buffer, inputSampleRate, result, 0);
  return result;
}

export function computeRmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

