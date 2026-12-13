// STAGE 8c — TEXT-TO-SPEECH (streaming). One sentence in, raw audio out, which starts arriving before the whole
// sentence is synthesised. Output is PCM16 mono so the browser can play it with plain Web Audio (no codec).

export type Gender = "female" | "male";
export const parseGender = (v: unknown): Gender | undefined => (v === "female" || v === "male" ? v : undefined);

export interface Tts {
  sampleRate: number;
  /** Yields audio bytes (PCM16 little-endian, mono) for `text`. Must stop promptly when `signal` aborts. */
  stream(text: string, signal: AbortSignal, gender?: Gender): AsyncIterable<Uint8Array>;
}

/** Network chunks can end mid-sample (odd byte count). A half sample played as audio is a click: re-align. */
export async function* alignPcm16(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let carry: number | null = null;
  for await (const chunk of chunks) {
    let bytes = chunk;
    if (carry !== null) {
      const joined = new Uint8Array(bytes.length + 1);
      joined[0] = carry; joined.set(bytes, 1);
      bytes = joined; carry = null;
    }
    if (bytes.length % 2 === 1) { carry = bytes[bytes.length - 1]; bytes = bytes.subarray(0, bytes.length - 1); }
    if (bytes.length) yield bytes;
  }
}

export function deepgramTts(apiKey: string, model = process.env.DEEPGRAM_TTS_MODEL ?? "aura-2-thalia-en"): Tts {
  const sampleRate = 24000;
  return {
    sampleRate,
    async *stream(text, signal, gender) {
      const voice = gender === "male" ? (process.env.DEEPGRAM_TTS_MODEL_MALE ?? "aura-2-orion-en") : gender === "female" ? (process.env.DEEPGRAM_TTS_MODEL_FEMALE ?? "aura-2-thalia-en") : model;
      const q = new URLSearchParams({ model: voice, encoding: "linear16", sample_rate: String(sampleRate), container: "none" });
      const res = await fetch(`https://api.deepgram.com/v1/speak?${q}`, {
        method: "POST", signal,
        headers: { Authorization: `Token ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok || !res.body) throw new Error(`text-to-speech failed (HTTP ${res.status})`);
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          if (value) yield value;
        }
      } finally { reader.releaseLock?.(); }
    },
  };
}
