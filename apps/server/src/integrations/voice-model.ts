import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { l2normalize, type SpeakerEmbedder } from '@eyeline/conversation-kit';
import { pcmToFloat32 } from './whisper.js';

/** The ONNX file transformers.js loads for a precision, inside the model's cache folder. */
const FILE_FOR: Record<string, string> = { fp32: 'model.onnx', fp16: 'model_fp16.onnx', int8: 'model_int8.onnx', uint8: 'model_uint8.onnx', q8: 'model_quantized.onnx' };

/** Read-only: is the model already downloaded (doctor), and is the runtime installed at all? */
export function voiceModelStatus(model: string, dtype: string, cacheDir: string): { runtime: boolean; cached: boolean } {
  let runtime = true;
  try {
    createRequire(import.meta.url).resolve('@huggingface/transformers');
  } catch {
    runtime = false;
  }
  return { runtime, cached: existsSync(join(cacheDir, model, 'onnx', FILE_FOR[dtype] ?? 'model.onnx')) };
}

/**
 * Local speaker model via transformers.js (ONNX on CPU), the runtime local
 * Whisper already uses. Turns speech into a 256-d voice vector; nothing leaves
 * this machine. ~1 s to load from cache, ~0.1 s per 3 s of speech (int8,
 * Apple silicon). One inference at a time, on two threads, so it never starves
 * speech-to-text. Returns null when the optional dependency or the model is
 * unavailable.
 */
export async function localSpeakerModel(model: string, dtype: string, cacheDir: string, log: (m: string) => void = () => {}): Promise<SpeakerEmbedder | null> {
  let tf: typeof import('@huggingface/transformers');
  try {
    tf = await import('@huggingface/transformers');
  } catch {
    log('voice id: @huggingface/transformers is not installed (npm install --include=optional)');
    return null;
  }
  try {
    tf.env.cacheDir = cacheDir;
    const t0 = Date.now();
    const extractor = await tf.AutoFeatureExtractor.from_pretrained(model);
    const net = await tf.AutoModel.from_pretrained(model, { dtype, session_options: { intraOpNumThreads: 2 } } as never);
    const run = async (pcm: Uint8Array): Promise<Float32Array> => {
      const inputs = await extractor(pcmToFloat32(pcm));
      const out = (await net(inputs)) as Record<string, { dims?: number[]; data?: ArrayLike<number> } | undefined>;
      const t = out['last_hidden_state'] ?? out['embeddings'] ?? Object.values(out).find((v) => v?.dims?.length === 2);
      if (!t?.data) throw new Error('the model returned no voice vector');
      return l2normalize(Float32Array.from(t.data));
    };
    let chain: Promise<unknown> = Promise.resolve();
    const embed = (pcm: Uint8Array): Promise<Float32Array> => {
      const p = chain.then(() => run(pcm));
      chain = p.catch(() => undefined);
      return p;
    };
    const warm = await embed(new Uint8Array(32_000)); // the first inference is the slow one
    log(`voice id: ${model} (${dtype}) ready in ${Date.now() - t0} ms`);
    return { id: `${model}@${dtype}`, dim: warm.length, embed };
  } catch (e) {
    log(`voice id: failed to load ${model}: ${(e as Error).message}`);
    return null;
  }
}
