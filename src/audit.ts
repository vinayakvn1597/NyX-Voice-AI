// STAGE 7 — AUDIT LOG
// An append-only record of every gated action: what was asked, who decided, what ran.
// One JSON object per line (JSONL), so it's easy to grep, tail, or load into a spreadsheet.
// It never throws: failing to log must not break the agent (but it does warn).

import fs from "node:fs";
import path from "node:path";

const clip = (v: unknown, n = 300): unknown => {
  if (typeof v === "string") return v.length > n ? `${v.slice(0, n)}…(+${v.length - n})` : v;
  if (Array.isArray(v)) return v.map((x) => clip(x, n));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, n)]));
  return v;
};

export function audit(entry: Record<string, unknown>): void {
  try {
    const file = path.resolve(process.env.AUDIT_FILE ?? "logs/audit.jsonl"); // read per call so tests can redirect it
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...(clip(entry) as object) }) + "\n", { mode: 0o600 });
  } catch (e: any) {
    console.warn(`audit log write failed: ${e?.message ?? e}`);
  }
}
