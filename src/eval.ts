// npm run eval                       replay recorded traces (free, deterministic)
// npm run eval:live -- --record      run the REAL model, save passing runs as traces
// flags: --case id[,id]  --trials N (live)  --strict  --save-baseline  --no-judge (live: skip LLM-as-judge rubrics)
// npm run eval:judge                 test the judge itself against human-labelled answers (calls the real model)
import fs from "node:fs";
import "./env.js";
import { llmJudge } from "./evals/judge.js";
import { createProvider } from "./provider.js";
import { REPORT_FILE, BASELINE_FILE, compareBaseline, formatReport, runEvals, toBaseline } from "./evals/runner.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const val = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };

const live = flag("live");
console.log(live ? "🧪 LIVE evals: calls the real model (costs money, results can vary)\n" : "🧪 REPLAY evals: recorded model answers, no network\n");
const results = await runEvals({
  mode: live ? "live" : "replay",
  only: val("case")?.split(","),
  trials: Number(val("trials") ?? 1),
  record: flag("record"),
  strict: flag("strict"),
  judge: live && !flag("no-judge") ? llmJudge(await createProvider(process.env.JUDGE_PROVIDER)) : undefined,
  onProgress: (l) => console.log("  …", l),
});
console.log("\n" + formatReport(results));
// The trace viewer (http://localhost:8787/traces) reads this: it never runs evals itself. Only whole-suite runs replace it.
if (!argv.includes("--case")) fs.writeFileSync(REPORT_FILE, JSON.stringify({ generatedAt: new Date().toISOString(), mode: live ? "live" : "replay", results }, null, 2) + "\n");

if (!live && fs.existsSync(BASELINE_FILE)) {
  const notes = compareBaseline(results, JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8")));
  if (notes.length) console.log("\nvs baseline:\n" + notes.map((n) => "  " + n).join("\n"));
}
if (flag("save-baseline")) { fs.writeFileSync(BASELINE_FILE, JSON.stringify(toBaseline(results), null, 2) + "\n"); console.log(`\nsaved ${BASELINE_FILE}`); }
process.exit(results.every((r) => r.passed === r.trials) ? 0 : 1);
