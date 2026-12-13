import type { SttFactory } from "./stt.js";
import type { Tts } from "./tts.js";
import { deepgramStt } from "./stt.js";
import { deepgramTts } from "./tts.js";

export type LiveProviders = { stt: SttFactory; tts: Tts };

/** Live voice needs a key in .env. Without one it is simply unavailable (the browser-voice of 8a/8b still works). */
export function createLiveProviders(): LiveProviders | undefined {
  const key = process.env.DEEPGRAM_API_KEY;
  if (!key) return undefined;
  return { stt: deepgramStt(key), tts: deepgramTts(key) };
}
