// STAGE 14 — THE TRACE VIEWER'S API (read-only).
//
//   GET /api/traces        → list of recorded runs, merged with the latest eval report (pass/fail, tokens, judge verdicts)
//   GET /api/traces/<id>   → one run's events, in order, ready to step through
//
// What this deliberately does NOT do:
//   • run evals (an eval run temporarily redirects the audit log: not something to do inside a live server).
//     `npm run eval` writes evals/last-report.json; this just reads it.
//   • write anything, take a path, or read any file but `<tracesDir>/<id>.jsonl` where id matches [a-z0-9_]+
//   • answer another website: the browser sends Origin; only our allowed origins get CORS headers (same list as the
//     WebSocket). And a Host check stops DNS-rebinding (a hostile page whose domain suddenly points at 127.0.0.1).

import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { connectorCatalog } from "./connectors.js";
import { readTrace, type TraceLine } from "./trace.js";

export type TraceApiOptions = { tracesDir: string; reportFile: string; allowedOrigins: () => string[]; port: () => number };

const ID_RE = /^[a-z0-9_]+$/;
const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  void res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));

export function readReport(file: string): { generatedAt?: string; mode?: string; results: any[] } {
  try {
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(r?.results) ? r : { results: [] };
  } catch { return { results: [] }; }
}

function summarizeTrace(file: string) {
  const lines = readTrace(file);
  const meta = lines.find((l): l is Extract<TraceLine, { t: "meta" }> => l.t === "meta");
  const events = lines.filter((l): l is Extract<TraceLine, { t: "event" }> => l.t === "event");
  let tokens = 0, costUsd = 0, modelCalls = 0, final = "";
  for (const { event } of events as any[]) {
    if (event.type === "model_start") modelCalls++;
    if (event.type === "model_end" && event.usage) { tokens += event.usage.inputTokens + event.usage.outputTokens; costUsd += event.usage.costUsd ?? 0; }
    if (event.type === "final") final = String(event.text ?? "");
  }
  return { meta, events, tokens, costUsd, modelCalls, final };
}

export function listTraces(o: Pick<TraceApiOptions, "tracesDir" | "reportFile">) {
  const report = readReport(o.reportFile);
  const byId = new Map(report.results.map((r: any) => [r.id, r]));
  let files: string[] = [];
  try { files = fs.readdirSync(o.tracesDir).filter((f) => f.endsWith(".jsonl")); } catch { /* no traces yet */ }
  const cases = files
    .map((f) => f.slice(0, -".jsonl".length))
    .filter((id) => ID_RE.test(id)) // skips .failed / .recording files
    .sort()
    .map((id) => {
      const s = summarizeTrace(path.join(o.tracesDir, `${id}.jsonl`));
      const r = byId.get(id);
      return {
        id, goal: s.meta?.goal ?? "", provider: s.meta?.provider ?? "", recordedAt: s.meta?.recordedAt ?? "",
        kind: r?.kind, passed: r ? r.passed === r.trials : undefined, checks: r?.checks, failures: r?.failures,
        modelCalls: s.modelCalls, tokens: s.tokens, costUsd: s.costUsd, final: s.final.slice(0, 300),
      };
    });
  return { generatedAt: report.generatedAt, mode: report.mode, cases };
}

export function getTrace(o: Pick<TraceApiOptions, "tracesDir" | "reportFile">, id: string) {
  if (!ID_RE.test(id)) return undefined;
  const file = path.join(o.tracesDir, `${id}.jsonl`);
  if (!fs.existsSync(file)) return undefined;
  const s = summarizeTrace(file);
  const r = readReport(o.reportFile).results.find((x: any) => x.id === id);
  return {
    id, goal: s.meta?.goal ?? "", provider: s.meta?.provider ?? "", recordedAt: s.meta?.recordedAt ?? "",
    kind: r?.kind, passed: r ? r.passed === r.trials : undefined, checks: r?.checks,
    modelCalls: s.modelCalls, tokens: s.tokens, costUsd: s.costUsd,
    events: s.events.map((e) => ({ at: e.at, event: e.event })),
  };
}

/** Returns true if the request was an /api/ request (handled, one way or another). */
export function handleApi(req: http.IncomingMessage, res: http.ServerResponse, o: TraceApiOptions): boolean {
  const url = new URL(req.url ?? "/", "http://x");
  if (!url.pathname.startsWith("/api/")) return false;

  const host = String(req.headers.host ?? "");
  const port = o.port();
  if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return json(res, 403, { error: "bad Host header" }), true;

  const origin = req.headers.origin;
  const cors: Record<string, string> = {};
  if (origin !== undefined) {
    if (!o.allowedOrigins().includes(origin)) return json(res, 403, { error: "origin not allowed" }), true;
    cors["access-control-allow-origin"] = origin;
    cors["vary"] = "origin";
  }
  if (req.method === "OPTIONS") { // CORS preflight (incl. Chrome's "may this public page talk to localhost?" question)
    if (req.headers["access-control-request-private-network"] === "true") cors["access-control-allow-private-network"] = "true";
    res.writeHead(204, { ...cors, "access-control-allow-methods": "GET", "access-control-max-age": "600" }).end();
    return true;
  }
  if (req.method !== "GET") return json(res, 405, { error: "read-only" }, cors), true;

  try {
    if (url.pathname === "/api/connectors") return json(res, 200, { connectors: connectorCatalog() }, cors), true; // names of env vars only, never values
    if (url.pathname === "/api/traces") return json(res, 200, listTraces(o), cors), true;
    const m = url.pathname.match(/^\/api\/traces\/([^/]+)$/);
    if (m) {
      const t = getTrace(o, decodeURIComponent(m[1]));
      return t ? json(res, 200, t, cors) : json(res, 404, { error: "no such trace" }, cors), true;
    }
  } catch (e: any) {
    return json(res, 500, { error: "could not read traces" }, cors), true; // never leak file paths
  }
  return json(res, 404, { error: "not found" }, cors), true;
}
