// npm run replay -- evals/traces/arithmetic.jsonl [--fast]
// Shows a recorded run exactly as it happened (same events, same timing). No model, no tools are run.
import { readTrace } from "./trace.js";
import { consoleSink, type AgentEvent } from "./events.js";

const file = process.argv[2];
if (!file) { console.error("Usage: npm run replay -- <trace.jsonl> [--fast]"); process.exit(1); }
const fast = process.argv.includes("--fast");
const lines = readTrace(file);
const meta = lines.find((l) => l.t === "meta");
if (meta?.t === "meta") console.log(`▶ ${meta.caseId}  (${meta.provider}, recorded ${meta.recordedAt})\n`);
let last = 0;
for (const l of lines) {
  if (l.t !== "event") continue;
  if (!fast) await new Promise((r) => setTimeout(r, Math.min(l.at - last, 1500)));
  last = l.at;
  consoleSink(l.event as AgentEvent);
}
