// Demo server: same real server + registry + loop, but a SCRIPTED model, so you can
// see the live feed without an API key or any network. Great for UI work.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "./server.js";
import { buildRegistry } from "./tools.js";
import { MemoryStore } from "./memory.js";
import type { Provider, Turn } from "./provider.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function demoModel(): Provider {
  const call = (id: string, name: string, args: any) => ({ id, name, args });
  const use = (...toolCalls: any[]): Turn => ({ text: "", finish: "tool_use", raw: {}, toolCalls });
  const say = (text: string): Turn => ({ text, finish: "done", raw: {}, toolCalls: [] });
  const self: any = {
    name: "demo/scripted-team",
    async generate({ system, messages, signal, onText }: any): Promise<Turn> {
      const turn = await this.think({ system, messages, signal });
      // pretend to stream: the real adapters do this from the network
      if (onText && turn.text) for (let i = 0; i < turn.text.length; i += 10) { onText(turn.text.slice(i, i + 10)); await sleep(60); }
      return turn;
    },
    async think({ system, messages, signal }: any): Promise<Turn> {
      await sleep(600);
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const role = /^You are an? (\w+) sub-agent/.exec(system)?.[1];
      const assistantTurns = messages.filter((m: any) => m.role === "assistant").length;
      if (role === "analyst")
        return assistantTurns === 0 ? use(call("c0", "calculate", { expression: "18500 + 3*4200 + 4*1500" })) : say("Total trip cost is 37100.");
      if (role === "researcher") {
        if (assistantTurns === 0) return use(call("c0", "read_file", { path: "../package.json" })); // a mistake the worker must recover from
        if (assistantTurns === 1) return use(call("c1", "read_file", { path: "notes.txt" }));
        return say("Budget: flights 18500, hotel 3 nights at 4200, food 4 days at 1500.");
      }
      // main agent. Stage 7 scenarios, picked by words in the goal:
      const lastUser = messages.map((m: any) => m.role).lastIndexOf("user");
      const goal = String((messages[lastUser] as any)?.text ?? "");
      const turns = messages.slice(lastUser).filter((m: any) => m.role === "assistant").length; // this run only
      if (/write|save/i.test(goal) && !/remember/i.test(goal)) {
        if (turns === 0) return use(call("r", "read_file", { path: "notes.txt" }));
        if (turns === 1) return use(call("w", "write_file", { path: "summary.md", content: "# Trip summary\n\nTotal: 37,100\n- flights 18,500\n- hotel 12,600\n- food 6,000\n" }));
        const denied = JSON.stringify(messages.at(-1)).includes("denied");
        return say(denied ? "Understood, I did not write summary.md." : "Saved the summary to workspace/summary.md.");
      }
      if (/remember/i.test(goal)) {
        if (turns === 0) return use(call("r", "read_file", { path: "notes.txt" }));
        if (turns === 1) return use(call("m", "remember", { text: "Trip budget total is 37,100", tags: ["trip"] }));
        return say(JSON.stringify(messages.at(-1)).includes("denied") ? "Okay, I did not save it." : "Saved to memory.");
      }
      if (turns === 0)
        return use(
          call("p", "make_plan", { steps: ["Find the budget lines in notes.txt", "Add up the total", "Report it briefly"] }),
          call("d1", "delegate_task", { role: "researcher", task: "Read notes.txt in the workspace and list every budget line with its amount." }),
          call("d2", "delegate_task", { role: "analyst", task: "Compute 18500 + 3*4200 + 4*1500 with your calculator and report the result." }),
        );
      return say("The trip costs 37,100 (flights 18,500 + hotel 12,600 + food 6,000). Two sub-agents worked in parallel; the researcher recovered from a sandbox error on its own.");
    },
  };
  return self as Provider;
}

// Everything the demo touches lives in a temp folder: it never writes to your real workspace or memory.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "harness-demo-"));
const workspace = path.join(sandbox, "workspace");
fs.mkdirSync(workspace);
fs.copyFileSync("workspace/notes.txt", path.join(workspace, "notes.txt"));
process.env.AUDIT_FILE ??= path.join(sandbox, "audit.jsonl");
const memory = new MemoryStore(path.join(sandbox, "memories.json"));
const registry = buildRegistry(memory, { workspace });

const { port } = await startServer({ port: Number(process.env.PORT ?? 8787), provider: demoModel(), registry, memory, approvalTimeoutMs: 60_000 });
console.log(`\n🎭 DEMO server (scripted model, no API key) → http://localhost:${port}\n`);
