// STAGE 8c — LIVE VOICE SESSION (one per browser socket)
//
//   mic PCM ─► [STT: words + end-of-turn + speech-started] ─► goal ─► agent run (voice mode)
//   speaker ◄─ PCM ◄─ [TTS, one sentence at a time, in order] ◄─ speech_chunk events
//
// BARGE-IN: when the user starts talking while we are speaking or working, everything stops at once:
// the audio queue is dropped, the browser is told to flush what it already has, and the run is cancelled.

import type { SttFactory, SttSession, SttEvent } from "./stt.js";
import { alignPcm16, type Gender, type Tts } from "./tts.js";

export type LiveDeps = {
  stt: SttFactory;
  tts: Tts;
  gender?: Gender; // which voice speaks (browser's choice; undefined = server default)
  maxMs: number; // hard cap per session: a forgotten open mic must not bill forever
  send(obj: unknown): void; // JSON to the browser
  sendAudio(pcm: Uint8Array): void; // binary to the browser
  runActive(): boolean;
  cancelRun(): void; // abort the current run (does not wait)
  submit(goal: string): Promise<void>; // cancel any run, wait for it to end, then start a voice run
  onStop(): void; // the session ended for any reason (user, error, time limit): owner should drop its reference
};

/** Speaks sentences strictly in order. Audio is sent faster than real time, so the next sentence is fetched while
 *  the previous one is still playing in the browser: no gaps, and no need to prefetch. */
export class SpeechPlayer {
  private queue: string[] = [];
  private draining = false;
  private ac = new AbortController();
  private playUntil = 0; // when the browser will have finished playing everything we sent (estimate)
  constructor(private tts: Tts, private sendAudio: (b: Uint8Array) => void, private onError: (m: string) => void, private gender?: Gender) {}

  get busy(): boolean { return this.draining || this.queue.length > 0 || Date.now() < this.playUntil; }

  enqueue(text: string): void {
    this.queue.push(text);
    if (!this.draining) void this.drain();
  }

  stop(): void {
    this.queue = [];
    this.ac.abort();
    this.ac = new AbortController();
    this.playUntil = 0;
    this.draining = false; // the old drain loop sees its aborted signal and exits on its own; a new one may start now
  }

  private async drain(): Promise<void> {
    this.draining = true;
    const ac = this.ac;
    try {
      while (this.queue.length && !ac.signal.aborted) {
        const text = this.queue.shift()!;
        try {
          for await (const pcm of alignPcm16(this.tts.stream(text, ac.signal, this.gender))) {
            if (ac.signal.aborted) break; // never send audio after a barge-in
            this.sendAudio(pcm);
            this.playUntil = Math.max(this.playUntil, Date.now()) + (pcm.length / 2 / this.tts.sampleRate) * 1000;
          }
        } catch (e: any) {
          if (ac.signal.aborted) break;
          this.onError(`speech synthesis failed: ${e?.message ?? e}`);
          this.queue = []; // don't hammer a failing service sentence after sentence
        }
      }
    } finally {
      if (!ac.signal.aborted) this.draining = false; // (after stop() the flag was already reset, and a new drain may own it)
    }
  }
}

export class LiveVoice {
  private stt: SttSession;
  private player: SpeechPlayer;
  private timer: NodeJS.Timeout;
  private turn: Promise<void> = Promise.resolve(); // user turns run strictly one after another
  private stopped = false;

  constructor(private deps: LiveDeps) {
    this.player = new SpeechPlayer(deps.tts, (b) => deps.sendAudio(b), (m) => deps.send({ type: "error", message: m }), deps.gender);
    this.stt = deps.stt((e) => this.onStt(e), (m) => { deps.send({ type: "error", message: m }); this.stop("speech-to-text unavailable"); });
    this.timer = setTimeout(() => this.stop("time limit reached"), deps.maxMs);
    deps.send({ type: "voice_ready", sampleRate: deps.tts.sampleRate, encoding: "pcm16" });
  }

  audio(pcm: Buffer): void { if (!this.stopped) this.stt.send(pcm); }

  /** Called for every speech_chunk the agent emits. */
  speak(text: string): void { if (!this.stopped) this.player.enqueue(text); }

  private onStt(e: SttEvent): void {
    if (this.stopped) return;
    if (e.type === "speech_started") {
      if (this.player.busy || this.deps.runActive()) this.bargeIn();
    } else if (e.type === "partial") {
      this.deps.send({ type: "transcript", text: e.text, final: false });
    } else {
      this.deps.send({ type: "transcript", text: e.text, final: true });
      this.player.stop();
      this.deps.send({ type: "audio_stop" });
      // The user spoke again: whatever we were doing is obsolete. Cancel NOW. (If we only queued the new goal, it
      // would wait for the old run to finish by itself, which for a long answer could be a long time.)
      if (this.deps.runActive()) this.deps.cancelRun();
      this.turn = this.turn.then(() => (this.stopped ? undefined : this.deps.submit(e.text))).catch(() => {});
    }
  }

  bargeIn(): void {
    this.player.stop();
    this.deps.send({ type: "audio_stop" }); // browser: drop everything already buffered
    this.deps.send({ type: "barge_in" });
    if (this.deps.runActive()) this.deps.cancelRun();
  }

  stop(reason: string): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.player.stop();
    this.stt.close();
    this.deps.send({ type: "voice_stopped", reason });
    this.deps.onStop();
  }
}
