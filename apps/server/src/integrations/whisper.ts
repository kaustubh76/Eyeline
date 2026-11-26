import type { Transcriber } from '@eyeline/conversation-kit';

/** Whisper's classic outputs on silence or noise - never real speech in a meeting. */
const HALLUCINATION = /^\s*(\[[^\]]*\]|\([^)]*\)|you\.?|thank you\.?|thanks for watching!?|bye\.?|\.+)\s*$/i;

export function pcmToFloat32(pcm: Uint8Array): Float32Array {
  const n = Math.floor(pcm.byteLength / 2);
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

export function cleanWhisper(text: string | undefined): string | null {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!t || HALLUCINATION.test(t)) return null;
  return t;
}

/**
 * Local Whisper via transformers.js (ONNX on CPU). Private and free: audio
 * never leaves this machine. ~0.6 s to load from cache, ~1 s per utterance on
 * an Apple-silicon laptop with whisper-base.en (q8). Returns null when the
 * optional dependency isn't installed.
 */
export async function localWhisper(model: string, cacheDir: string, log: (m: string) => void = () => {}): Promise<Transcriber | null> {
  let tf: typeof import('@huggingface/transformers');
  try {
    tf = await import('@huggingface/transformers');
  } catch {
    log('local whisper: @huggingface/transformers is not installed (npm install --include=optional)');
    return null;
  }
  try {
    tf.env.cacheDir = cacheDir;
    const t0 = Date.now();
    const asr = await tf.pipeline('automatic-speech-recognition', model, { dtype: 'q8' });
    await asr(new Float32Array(16_000)); // warm-up: the first inference is the slow one
    log(`local whisper: ${model} ready in ${Date.now() - t0} ms`);
    return async (pcm) => {
      const out = (await asr(pcmToFloat32(pcm))) as { text?: string } | { text?: string }[];
      return cleanWhisper(Array.isArray(out) ? out[0]?.text : out.text);
    };
  } catch (e) {
    log(`local whisper: failed to load ${model}: ${(e as Error).message}`);
    return null;
  }
}
