// STAGE 7 — HUMAN-IN-THE-LOOP: approval gates
//
// Everything so far let the model act freely inside a sandbox. Some actions deserve a human "yes":
// writing files, saving to long-term memory after reading untrusted content, later: sending email, paying…
//
// The pattern:
//   1. a tool DECLARES when it needs approval (tool.approval(args, ctx) → a reason, or null)
//   2. the registry pauses, builds a request and asks an APPROVER (terminal prompt / browser button / test stub)
//   3. approved → the EXACT arguments the human saw are executed; denied → the model gets an error it can read
//
// Design rules (each one is a real failure mode):
//   • fail closed: no approver connected, a crash, a timeout, a cancelled run ⇒ the action does NOT happen
//   • approve what you SEE: the human is shown the exact args; a frozen copy of those args is what runs
//   • the human can only judge what is displayed, so previews are complete (not truncated) and stripped of
//     terminal-control / invisible characters that could disguise the prompt
//   • gate sparingly: if everything needs a click, people click "yes" without reading (approval fatigue)

import readline from "node:readline/promises";

export type ApprovalRequest = {
  id: string;
  agent: string; // which agent is asking ("main", "a1:analyst")
  tool: string;
  args: unknown;
  reason: string; // why this needs a human
  preview: string; // human-readable, sanitised description of exactly what will happen
};

export type Decision = {
  decision: "approve" | "deny";
  by: "user" | "timeout" | "cancelled" | "policy";
  note?: string; // optional text from the human, passed back to the model on denial
};

export type Approver = (req: ApprovalRequest, signal?: AbortSignal) => Promise<Decision>;

/** Default when nobody is connected to answer. */
export const failClosed: Approver = async () => ({
  decision: "deny",
  by: "policy",
  note: "no approver is connected, so actions that need approval are blocked",
});

// Control characters, bidi overrides, zero-width characters: all can make a prompt show something else
// than what will run. (Tab and newline are kept.)
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;
export const PREVIEW_MAX = 2000;

export function safePreview(s: string, max = PREVIEW_MAX): string {
  const clean = s.replace(INVISIBLE, "�");
  return clean.length > max ? `${clean.slice(0, max)}\n…[${clean.length - max} more characters not shown]` : clean;
}

/** Terminal approver for `npm run agent`. Questions are asked one at a time. */
let queue: Promise<unknown> = Promise.resolve();
export const cliApprover: Approver = (req, signal) => {
  const ask = async (): Promise<Decision> => {
    if (!process.stdin.isTTY) return { decision: "deny", by: "policy", note: "not an interactive terminal" };
    if (signal?.aborted) return { decision: "deny", by: "cancelled" };
    const body = safePreview(req.preview).split("\n").map((l) => `   │ ${l}`).join("\n");
    console.log(`\n🔐 APPROVAL NEEDED — ${req.tool}  (asked by ${req.agent})\n   why: ${safePreview(req.reason, 300)}\n${body}\n`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const onAbort = () => rl.close();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const a = (await rl.question("   Approve? [y/N — or type a reason to deny] ")).trim();
      if (/^y(es)?$/i.test(a)) return { decision: "approve", by: "user" };
      return { decision: "deny", by: "user", note: /^n(o)?$/i.test(a) || !a ? undefined : a.slice(0, 300) };
    } catch {
      return { decision: "deny", by: "cancelled" }; // readline closed by abort
    } finally {
      signal?.removeEventListener("abort", onAbort);
      rl.close();
    }
  };
  const p = queue.then(ask, ask);
  queue = p.catch(() => {});
  return p;
};
