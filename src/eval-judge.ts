// npm run eval:judge [-- --repeat N]
// Tests the JUDGE: runs it on answers a human labelled and reports agreement. Calls the real model.
// Judge = JUDGE_PROVIDER (default: the same brain as the agent). A model grading its own family's output tends to be
// kinder than it should be, so for serious use point JUDGE_PROVIDER at a different model.
import "./env.js";
import { createProvider } from "./provider.js";
import { calibrate, llmJudge } from "./evals/judge.js";
import { CALIBRATION } from "./evals/judge-calibration.js";

const i = process.argv.indexOf("--repeat");
const repeat = Math.max(1, Number(i >= 0 ? process.argv[i + 1] : 1) || 1);
const provider = await createProvider(process.env.JUDGE_PROVIDER);
console.log(`⚖️  judge: ${provider.name}, ${CALIBRATION.length} labelled answers x ${repeat}\n`);
const judge = llmJudge(provider);
let agree = 0, total = 0;
const missCount = new Map<string, { n: number; human: string; judge: string; reason: string }>();
for (let r = 0; r < repeat; r++) {
  const res = await calibrate(judge, CALIBRATION);
  agree += res.agree; total += res.total;
  for (const m of res.misses) missCount.set(m.name, { ...m, n: (missCount.get(m.name)?.n ?? 0) + 1 });
}
for (const [name, m] of missCount) console.log(`❌ ${name}: human says ${m.human}, judge said ${m.judge} (${m.n}/${repeat}) — ${m.reason}`);
console.log(`\nagreement with the human labels: ${agree}/${total} (${Math.round((100 * agree) / total)}%)`);
process.exit(agree === total ? 0 : 1);
