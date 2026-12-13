import "./env.js";
import { runAgent } from "./loop.js";
import { consoleSink } from "./events.js";
import { cliApprover } from "./approvals.js";

const goal = process.argv.slice(2).join(" ");
if (!goal) {
  console.error('Usage: npm run agent -- "your goal here"');
  process.exit(1);
}

console.log(`\n🎯 Goal: ${goal}\n`);
try {
  const answer = await runAgent(goal, { emit: consoleSink, approver: cliApprover });
  console.log(`\n✅ ${answer}\n`);
} catch (e: any) {
  console.error(`\n❌ ${e.message}\n`);
  process.exit(1);
}
