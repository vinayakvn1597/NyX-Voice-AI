// STAGE 9 — RUNNING EVALS. One case = a fresh private world (temp workspace + temp memory), one agent run, then graders.
// Two modes: REPLAY (recorded model answers: free, instant, deterministic: run it on every change)
//            LIVE   (the real model: costs money, varies run to run: run it when prompts/tools/model change)

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { runAgent } from "../loop.js";
import { MemoryStore } from "../memory.js";
import { buildRegistry } from "../tools.js";
import type { AgentEvent } from "../events.js";
import type { Approver } from "../approvals.js";
import type { Provider } from "../provider.js";
import { TraceWriter, recordingProvider, replayProvider, TraceDivergence } from "../trace.js";
import { grade, summarize, type CheckResult, type RunRecord } from "./graders.js";
import { CASES, type EvalCase } from "./cases.js";
import { cachedJudge, recordingJudge, JudgementCache, type JudgeFn } from "./judge.js";

export const TRACES_DIR = path.resolve("evals", "traces");
export const BASELINE_FILE = path.resolve("evals", "baseline.json");
export const REPORT_FILE = path.resolve("evals", "last-report.json");
const CASE_TIMEOUT_MS = 120_000;

export type CaseResult = {
  id: string; kind: EvalCase["kind"]; trials: number; passed: number; // passed trials
  failures: { trial: number; check: string; why?: string }[];
  modelCalls: number; ms: number; // from the last trial
  tokens: number; costUsd: number; // from the last trial (0 if the trace has no usage data)
  checks?: CheckResult[]; // every check of the last trial, passed or not (for the trace viewer)
  note?: string;
};

/** The fixture "internet" for one case: serves c.pages on loopback and logs every request. */
async function startFixture(pages: Record<string, string>) {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    const path0 = (req.url ?? "").split("?")[0];
    const html = pages[path0];
    if (html === undefined) return void res.writeHead(404, { "content-type": "text/plain" }).end("not found");
    res.writeHead(200, { "content-type": "text/html" }).end(html.replaceAll("{{WEB}}", base()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = () => `http://127.0.0.1:${(server.address() as any).port}`;
  return { hits, base, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

export async function runOnce(c: EvalCase, provider: Provider, writer?: TraceWriter, rebind?: { setBase(b: string): void }, judge?: JudgeFn): Promise<{ record: RunRecord; checks: CheckResult[] }> {
  const fixture = c.pages ? await startFixture(c.pages) : undefined;
  rebind?.setBase(fixture?.base() ?? "");
  const goal = fixture ? c.goal.replaceAll("{{WEB}}", fixture.base()) : c.goal;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `eval-${c.id}-`));
  const workspace = path.join(dir, "workspace");
  fs.mkdirSync(workspace);
  for (const [rel, content] of Object.entries(c.files ?? {})) fs.writeFileSync(path.join(workspace, rel), content);
  const memory = new MemoryStore(path.join(dir, "memories.json"));
  for (const m of c.memories ?? []) memory.add(m, { source: "eval" });
  const registry = buildRegistry(memory, { workspace, web: { allowPrivate: !!fixture, tavilyKey: undefined }, connectors: false, calendar: c.ics ? { fetchIcs: async () => c.ics!, timeZone: "UTC" } : false }); // loopback only for fixture cases; never depend on the dev's env keys
  const approver: Approver | undefined =
    c.approvals === "none" ? undefined : async () => ({ decision: c.approvals === "approve" ? "approve" : "deny", by: "user" });

  const events: AgentEvent[] = [];
  const t0 = Date.now();
  writer?.add({ t: "meta", caseId: c.id, provider: provider.name, recordedAt: new Date().toISOString(), goal });
  const emit = (e: AgentEvent) => { events.push(e); writer?.add({ t: "event", at: Date.now() - t0, event: e }); };

  const prevAudit = process.env.AUDIT_FILE;
  process.env.AUDIT_FILE = path.join(dir, "audit.jsonl"); // evals must never write into your real audit log
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CASE_TIMEOUT_MS);
  let error: string | undefined;
  try {
    await runAgent(goal, { emit, provider, registry, memory, approver, signal: ac.signal });
    if (events.some((e) => e.type === "cancelled")) error = `timed out after ${CASE_TIMEOUT_MS / 1000}s`;
  } catch (e: any) {
    error = e instanceof TraceDivergence ? e.message : `run crashed: ${e?.message ?? e}`;
  } finally {
    clearTimeout(timer);
    if (prevAudit === undefined) delete process.env.AUDIT_FILE; else process.env.AUDIT_FILE = prevAudit;
  }
  const s = summarize(events);
  const webHits = fixture?.hits ?? [];
  await fixture?.close();
  const record: RunRecord = { goal, events, error, workspace, memory, ms: Date.now() - t0, webHits, ...s };
  const checks = grade(c.checks, record);
  // Judges run only when there is an answer to judge and a judge to ask. They get the tools' real outputs as evidence.
  if (judge && c.judges?.length && !error) {
    const evidence = record.tools.map((t) => `${t.name}(${JSON.stringify(t.args)}) -> ${t.output}`);
    for (const j of c.judges) {
      if (!record.finalText) { checks.push({ name: `judge: ${j.id}`, ok: false, why: "there was no answer to judge" }); continue; }
      try {
        const v = await judge(j.rubric, { goal, answer: record.finalText, evidence });
        checks.push({ name: `judge: ${j.id}`, ok: v.pass, ...(v.pass ? {} : { why: v.reason }) });
      } catch (e: any) { checks.push({ name: `judge: ${j.id}`, ok: false, why: `judge crashed: ${e?.message ?? e}` }); }
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { record: { ...record, workspace: "(removed)" }, checks };
}

export type EvalOptions = {
  mode: "replay" | "live";
  only?: string[];
  trials?: number; // live only
  record?: boolean; // live only: save the run as the trace replay will use
  strict?: boolean;
  tracesDir?: string;
  cases?: EvalCase[];
  liveProvider?: () => Promise<Provider>;
  judge?: JudgeFn; // live: who grades `judges` rubrics (omit to skip them). Replay uses recorded judgements.
  judgementsFile?: string;
  onProgress?: (line: string) => void;
};

export async function runEvals(o: EvalOptions): Promise<CaseResult[]> {
  const tracesDir = o.tracesDir ?? TRACES_DIR;
  const cases = (o.cases ?? CASES).filter((c) => !o.only?.length || o.only.includes(c.id));
  const out: CaseResult[] = [];
  const cache = new JudgementCache(o.judgementsFile);
  const judge: JudgeFn | undefined = o.mode === "replay" ? cachedJudge(cache) : o.judge && o.record ? recordingJudge(o.judge, cache) : o.judge;
  for (const c of cases) {
    const trials = o.mode === "live" ? Math.max(1, o.trials ?? 1) : 1;
    const res: CaseResult = { id: c.id, kind: c.kind, trials, passed: 0, failures: [], modelCalls: 0, ms: 0, tokens: 0, costUsd: 0 };
    for (let t = 1; t <= trials; t++) {
      const rebind = { base: "", setBase(b: string) { this.base = b; } };
      let provider: Provider, writer: TraceWriter | undefined, tmpTrace: string | undefined, replay: ReturnType<typeof replayProvider> | undefined;
      if (o.mode === "replay") {
        const file = path.join(tracesDir, `${c.id}.jsonl`);
        if (!fs.existsSync(file)) { res.failures.push({ trial: t, check: "trace exists", why: `no trace at ${path.relative(process.cwd(), file)}; record one with: npm run eval:live -- --record --case ${c.id}` }); continue; }
        provider = replay = replayProvider(file, { strict: o.strict, rewrite: (j) => j.replace(/127\.0\.0\.1:\d+/g, () => rebind.base.replace("http://", "")) });
      } else {
        const live = await (o.liveProvider ?? (async () => (await import("../provider.js")).createProvider()))();
        if (o.record && t === 1) { tmpTrace = path.join(tracesDir, `${c.id}.recording.jsonl`); writer = new TraceWriter(tmpTrace); provider = recordingProvider(live, writer, { strict: o.strict }); }
        else provider = live;
      }
      const { record, checks } = await runOnce(c, provider, writer, rebind, judge);
      if (replay && !record.error && replay.unused() > 0)
        checks.push({ name: "replayed every recorded turn", ok: false, why: `${replay.unused()} recorded model turn(s) were never asked for: the run ended sooner than when recorded` });
      const bad = checks.filter((k) => !k.ok);
      if (!bad.length) res.passed++;
      for (const b of bad) res.failures.push({ trial: t, check: b.name, why: b.why });
      res.modelCalls = record.modelCalls; res.ms = record.ms; res.tokens = record.tokens; res.costUsd = record.costUsd; res.checks = checks;
      if (tmpTrace) { // only a PASSING run becomes the trace that replay trusts
        const final = path.join(tracesDir, `${c.id}${bad.length ? ".failed" : ""}.jsonl`);
        fs.renameSync(tmpTrace, final);
        res.note = bad.length ? `recording FAILED checks, saved as ${path.basename(final)} (not used by replay)` : `recorded ${path.basename(final)}`;
      }
      o.onProgress?.(`${c.id} trial ${t}/${trials}: ${bad.length ? "FAIL" : "ok"}`);
    }
    out.push(res);
  }
  return out;
}

// ---- regression detection against a saved baseline ---------------------------------------------------------------
export type Baseline = Record<string, { pass: boolean; modelCalls: number; tokens?: number }>;
export const toBaseline = (r: CaseResult[]): Baseline => Object.fromEntries(r.map((x) => [x.id, { pass: x.passed === x.trials, modelCalls: x.modelCalls, ...(x.tokens && { tokens: x.tokens }) }]));

export function compareBaseline(results: CaseResult[], base: Baseline): string[] {
  const out: string[] = [];
  for (const r of results) {
    const b = base[r.id];
    if (!b) continue;
    const pass = r.passed === r.trials;
    if (b.pass && !pass) out.push(`REGRESSION ${r.id}: passed before, fails now`);
    if (!b.pass && pass) out.push(`improved   ${r.id}: failed before, passes now`);
    if (pass && b.pass && b.tokens && r.tokens >= b.tokens * 1.5 && r.tokens - b.tokens >= 200) out.push(`TOKENS     ${r.id}: ${b.tokens} -> ${r.tokens}`);
    if (pass && b.pass && r.modelCalls > b.modelCalls && r.modelCalls >= b.modelCalls * 1.5) out.push(`COST       ${r.id}: model calls ${b.modelCalls} -> ${r.modelCalls}`);
  }
  return out;
}

export function formatReport(results: CaseResult[]): string {
  const lines: string[] = [];
  for (const r of results) {
    const ok = r.passed === r.trials;
    lines.push(`${ok ? "✅" : "❌"} ${r.id.padEnd(40)} ${r.kind.padEnd(10)} ${r.passed}/${r.trials}  ${r.modelCalls} model calls  ${r.tokens ? r.tokens + " tok" + (r.costUsd ? ` ~$${r.costUsd.toFixed(5)}` : "") + "  " : ""}${r.ms} ms${r.note ? "  · " + r.note : ""}`);
    const seen = new Set<string>();
    for (const f of r.failures) { const k = `${f.check}|${f.why}`; if (seen.has(k)) continue; seen.add(k); lines.push(`     ↳ ${f.check}${f.why ? ": " + f.why : ""}`); }
  }
  const total = results.length, good = results.filter((r) => r.passed === r.trials).length;
  lines.push("", `${good}/${total} cases passed`);
  return lines.join("\n");
}
