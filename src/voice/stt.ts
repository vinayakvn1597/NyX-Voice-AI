// STAGE 8c — SPEECH-TO-TEXT (streaming). The browser sends raw microphone audio; Deepgram sends back words AND
// tells us when the speaker has finished (endpointing) and when they START talking (used for barge-in).
//
// This is "voice activity detection" done by the provider: you do not click to end your turn any more.

import WebSocket from "ws";

export type SttEvent =
  | { type: "speech_started" } // the user began talking (barge-in trigger)
  | { type: "partial"; text: string } // live words so far, may still change
  | { type: "final"; text: string }; // the user finished an utterance: this is the goal

export interface SttSession {
  send(pcm16: Buffer): void; // 16 kHz, mono, signed 16-bit little-endian
  close(): void;
}
export type SttFactory = (onEvent: (e: SttEvent) => void, onError: (message: string) => void) => SttSession;

/**
 * Pure logic, easy to test: turn Deepgram's JSON messages into our three events.
 * `is_final` segments are stable pieces of ONE utterance. We collect them and only emit `final` when Deepgram says
 * the speaker stopped (`speech_final`, or the slower `UtteranceEnd` fallback).
 */
export class UtteranceAssembler {
  private parts: string[] = [];
  handle(msg: any): SttEvent[] {
    switch (msg?.type) {
      case "SpeechStarted":
        return [{ type: "speech_started" }];
      case "Results": {
        const t: string = (msg.channel?.alternatives?.[0]?.transcript ?? "").trim();
        if (!msg.is_final) return t ? [{ type: "partial", text: [...this.parts, t].join(" ") }] : [];
        if (t) this.parts.push(t);
        if (msg.speech_final) return this.flush();
        return this.parts.length ? [{ type: "partial", text: this.parts.join(" ") }] : [];
      }
      case "UtteranceEnd":
        return this.flush();
      default:
        return [];
    }
  }
  flush(): SttEvent[] {
    const text = this.parts.join(" ").trim();
    this.parts = [];
    return text ? [{ type: "final", text }] : [];
  }
}

export function deepgramStt(apiKey: string, model = process.env.DEEPGRAM_STT_MODEL ?? "nova-3"): SttFactory {
  return (onEvent, onError) => {
    const q = new URLSearchParams({
      model, encoding: "linear16", sample_rate: "16000", channels: "1",
      interim_results: "true", endpointing: "600", utterance_end_ms: "1500", vad_events: "true", smart_format: "true",
    });
    const dg = new WebSocket(`wss://api.deepgram.com/v1/listen?${q}`, { headers: { Authorization: `Token ${apiKey}` } });
    const assembler = new UtteranceAssembler();
    const backlog: Buffer[] = []; // audio captured while the connection is still opening
    let open = false, closed = false;

    dg.on("open", () => { open = true; for (const b of backlog.splice(0)) dg.send(b); });
    dg.on("message", (data, isBinary) => {
      if (isBinary) return;
      try { for (const e of assembler.handle(JSON.parse(data.toString()))) onEvent(e); } catch { /* ignore malformed */ }
    });
    dg.on("unexpected-response", (_req, res) => { onError(`speech-to-text rejected the connection (HTTP ${res.statusCode}). Check DEEPGRAM_API_KEY.`); });
    dg.on("error", (e) => { if (!closed) onError(`speech-to-text error: ${e.message}`); });
    dg.on("close", () => { if (!closed) onError("speech-to-text connection closed"); });

    return {
      send(pcm) {
        if (closed) return;
        if (open) dg.send(pcm);
        else if (backlog.length < 200) backlog.push(pcm); // bounded: never buffer forever
      },
      close() {
        closed = true;
        try { if (open) dg.send(JSON.stringify({ type: "CloseStream" })); dg.close(); } catch { /* already gone */ }
      },
    };
  };
}
