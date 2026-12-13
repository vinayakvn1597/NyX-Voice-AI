// STAGE 3 — THE WEBSOCKET SERVER
// Wraps runAgent() and forwards its events to the browser.
//
//   browser ──{type:"run", goal}──►  server ──► runAgent(goal, {emit, signal})
//   browser ◄──{seq, ts, ...event}──  server ◄── emit(event)
//   browser ──{type:"cancel"}─────►  server ──► controller.abort()
//
// WebSocket (not plain HTTP) because the channel is two-way and long-lived:
// events stream out while "cancel" (and later, voice) stream in.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { runAgent, type Session } from "./loop.js";
import type { AgentEvent } from "./events.js";
import type { Provider } from "./provider.js";
import type { ToolRegistry } from "./registry.js";
import type { MemoryStore } from "./memory.js";
import type { Approver, Decision } from "./approvals.js";
import { LiveVoice } from "./voice/live.js";
import { createLiveProviders, type LiveProviders } from "./voice/providers.js";
import { handleApi } from "./trace-api.js";
import { parseGender } from "./voice/tts.js";

const MAX_GOAL_CHARS = 2000;
const INDEX_HTML = path.resolve("public", "index.html");
const TRACES_HTML = path.resolve("public", "traces.html");

export type ServerOptions = {
  port: number;
  provider?: Provider; // injectable for tests
  allowedOrigins?: string[];
  registry?: ToolRegistry; // injectable for tests / the demo
  memory?: MemoryStore;
  approvalTimeoutMs?: number; // how long a human has to answer before the action is denied
  liveVoice?: LiveProviders | null; // injectable (fakes in tests). Default: Deepgram if DEEPGRAM_API_KEY is set
  liveVoiceMaxMs?: number; // hard cap on one live-voice session (default 15 min)
  tracesDir?: string; // recorded runs for the trace viewer (default evals/traces)
  reportFile?: string; // latest eval report (default evals/last-report.json)
};

const MAX_AUDIO_FRAME_BYTES = 256 * 1024; // a mic frame is ~3 KB; anything this big is not audio from our page

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

export async function startServer(opts: ServerOptions): Promise<{ port: number; close(): Promise<void> }> {
  // ---- HTTP: two fixed pages + a read-only JSON API. No file paths come from the request. ----
  const httpServer = http.createServer((req, res) => {
    if (handleApi(req, res, {
      tracesDir: opts.tracesDir ?? path.resolve("evals", "traces"),
      reportFile: opts.reportFile ?? path.resolve("evals", "last-report.json"),
      allowedOrigins: () => allowed,
      port: () => (httpServer.address() as { port: number }).port,
    })) return;
    if (req.url === "/traces") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(fs.readFileSync(TRACES_HTML));
    } else if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(fs.readFileSync(INDEX_HTML));
    } else {
      res.writeHead(404).end("Not found");
    }
  });

  // Filled in once we know the real port (tests pass port 0).
  let allowed: string[] = [];

  // ---- WebSocket: SECURITY ----
  // Any website you visit can try `new WebSocket("ws://localhost:8787")` from its own JS
  // (cross-site WebSocket hijacking). Browsers always send the page's Origin, so we only
  // accept our own page. Without this check, a random site could run your agent + API key.
  const wss = new WebSocketServer({
    server: httpServer,
    verifyClient: ({ origin }: { origin?: string }) => !origin || allowed.includes(origin),
    maxPayload: MAX_AUDIO_FRAME_BYTES,
  });
  const liveProviders = opts.liveVoice === undefined ? createLiveProviders() : opts.liveVoice ?? undefined;

  wss.on("connection", (ws: WebSocket) => {
    let controller: AbortController | null = null;
    let currentRun: Promise<void> = Promise.resolve();
    let live: LiveVoice | null = null;
    const session: Session = { messages: [] }; // this tab's conversation (short-term memory)

    // Approval requests waiting for a click. Per SOCKET: another tab can't answer this tab's questions.
    const pending = new Map<string, (d: Decision) => void>();
    const approver: Approver = (req, signal) =>
      new Promise<Decision>((resolve) => {
        const ms = opts.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
        const finish = (d: Decision) => {
          if (!pending.delete(req.id)) return; // already answered
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(d);
        };
        const onAbort = () => finish({ decision: "deny", by: "cancelled" });
        const timer = setTimeout(() => finish({ decision: "deny", by: "timeout", note: `no answer within ${Math.round(ms / 1000)}s` }), ms);
        pending.set(req.id, finish);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });

    const send = (obj: unknown) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    };

    // One run at a time per socket. Used by typed/clicked runs AND by live voice.
    const runGoal = (goal: string, voice: boolean): Promise<void> => {
      const ctl = (controller = new AbortController());
      let seq = 0;
      const emit = (e: AgentEvent) => {
        send({ seq: ++seq, ts: Date.now(), ...e });
        if (e.type === "speech_chunk") live?.speak(e.text); // sentence → text-to-speech → audio frames
      };
      currentRun = (async () => {
        try {
          await runAgent(goal, { emit, signal: ctl.signal, provider: opts.provider, session, approver, voice, persona: process.env.PERSONA !== "off", registry: opts.registry, memory: opts.memory });
        } catch (e: any) {
          emit({ type: "error", message: e?.message ?? String(e) });
        } finally {
          if (controller === ctl) controller = null;
        }
      })();
      return currentRun;
    };

    ws.on("message", async (raw, isBinary) => {
      if (isBinary) return void live?.audio(raw as Buffer); // microphone audio (ignored unless live voice is on)
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send({ type: "error", message: "messages must be JSON" });
      }

      if (msg.type === "cancel") return controller?.abort();
      if (msg.type === "voice_start") {
        if (!liveProviders) return send({ type: "error", message: "live voice is not configured: put DEEPGRAM_API_KEY in .env and restart" });
        if (live) return;
        live = new LiveVoice({
          stt: liveProviders.stt, tts: liveProviders.tts, gender: parseGender(msg.gender), maxMs: opts.liveVoiceMaxMs ?? 15 * 60_000,
          send, sendAudio: (b) => { if (ws.readyState === ws.OPEN) ws.send(b, { binary: true }); },
          runActive: () => controller !== null,
          cancelRun: () => controller?.abort(),
          submit: async (goal) => { controller?.abort(); await currentRun; await runGoal(goal.slice(0, MAX_GOAL_CHARS), true); },
          onStop: () => { live = null; },
        });
        return;
      }
      if (msg.type === "voice_stop") { live?.stop("stopped"); live = null; return; }
      if (msg.type === "approve") { // the human's answer to an approval_request event
        const finish = typeof msg.id === "string" ? pending.get(msg.id) : undefined;
        if (!finish) return send({ type: "error", message: "no pending approval with that id (already answered, timed out, or not yours)" });
        if (msg.decision !== "approve" && msg.decision !== "deny") return send({ type: "error", message: "decision must be 'approve' or 'deny'" });
        const note = typeof msg.note === "string" ? msg.note.trim().slice(0, 300) : undefined;
        return finish({ decision: msg.decision, by: "user", note: note || undefined });
      }
      if (msg.type === "reset") { // "New conversation": forget short-term history (long-term notes stay)
        if (controller) return send({ type: "error", message: "stop the current run before starting a new conversation" });
        session.messages = [];
        return;
      }

      if (msg.type === "run") {
        if (controller) return send({ type: "error", message: "a run is already in progress" });
        const goal = typeof msg.goal === "string" ? msg.goal.trim() : "";
        if (!goal) return send({ type: "error", message: "goal must be a non-empty string" });
        if (goal.length > MAX_GOAL_CHARS) return send({ type: "error", message: `goal too long (max ${MAX_GOAL_CHARS})` });

        return void (await runGoal(goal, msg.voice === true));
      }

      send({ type: "error", message: `unknown message type '${msg.type}'` });
    });

    // Without a listener, a protocol error (e.g. an oversized frame) is an uncaught exception that kills the server.
    ws.on("error", () => ws.terminate());

    // Tab closed or network dropped → stop spending money on an answer nobody can see.
    ws.on("close", () => {
      live?.stop("socket closed"); live = null;
      controller?.abort(); // also denies any pending approvals via their abort signal
      for (const finish of [...pending.values()]) finish({ decision: "deny", by: "cancelled" });
    });
  });

  // Bind to loopback only: other machines on your Wi-Fi can't reach it.
  await new Promise<void>((resolve) => httpServer.listen(opts.port, "127.0.0.1", resolve));
  const port = (httpServer.address() as { port: number }).port;
  const extra = (process.env.WS_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  allowed = opts.allowedOrigins ?? [`http://localhost:${port}`, `http://127.0.0.1:${port}`, ...extra];

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => httpServer.close(() => resolve()));
      }),
  };
}
