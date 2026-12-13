// STAGE 5 — TOOLS: now built by a function so tests (and later, sub-agents) can get their own
// registry with their own memory store.

import { connectorTools, type ConnectorOptions } from "./connectors.js";
import fs from "node:fs";
import path from "node:path";
import { ToolRegistry } from "./registry.js";
import { MemoryStore } from "./memory.js";
import { orchestrationTools } from "./orchestrate.js";
import { webTools, type WebOptions } from "./web.js";
import { calendarTools, type CalendarOptions } from "./calendar.js";

const DEFAULT_WORKSPACE = path.resolve(process.env.WORKSPACE_DIR ?? "workspace");

// Only these can be written: nothing that something else might later execute (.sh, .js, .py, .plist…).
const WRITE_EXT = new Set([".txt", ".md", ".csv", ".json"]);
// The approval preview shows the WHOLE file, so a human can review everything they are approving.
export const MAX_WRITE_CHARS = 2000;

/**
 * Resolve `rel` inside `root`, refusing anything that escapes it, INCLUDING through symlinks
 * (a symlink inside the workspace pointing at ~/.ssh would pass a plain prefix check).
 */
export function safePath(root: string, rel: string): string {
  const target = path.resolve(root, rel);
  if (!target.startsWith(root + path.sep)) throw new Error("path is outside the workspace");
  let probe = target; // deepest ancestor that already exists
  while (!fs.existsSync(probe) && probe !== path.dirname(probe)) probe = path.dirname(probe);
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch { /* root not created yet: nothing to escape through */ }
  const realProbe = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
  if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep) && fs.existsSync(root)) throw new Error("path is outside the workspace");
  return target;
}

export function buildRegistry(memory: MemoryStore, opts: { workspace?: string; web?: WebOptions | false; calendar?: CalendarOptions | false; connectors?: ConnectorOptions | false } = {}): ToolRegistry {
  const WORKSPACE = path.resolve(opts.workspace ?? DEFAULT_WORKSPACE);
  const reg = new ToolRegistry()
    .register({
      name: "calculate",
      description:
        "Evaluate an arithmetic expression. Supports + - * / % ( ) and decimals. " +
        "Use this for any math instead of computing in your head.",
      parameters: {
        type: "object",
        properties: { expression: { type: "string", description: "e.g. '(12.5 * 4) / 3'" } },
        required: ["expression"],
      },
      run({ expression }: { expression: string }) {
        // Whitelist characters before evaluating. Never eval raw model output.
        if (!/^[0-9+\-*/%().\s]+$/.test(expression)) throw new Error("only numbers and + - * / % ( ) are allowed");
        const result = Function(`"use strict"; return (${expression});`)();
        if (typeof result !== "number" || !Number.isFinite(result)) throw new Error("expression did not produce a finite number");
        return String(result);
      },
    })
    .register({
      name: "read_file",
      description: "Read a UTF-8 text file from the ./workspace folder. Path is relative to it.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "e.g. 'notes.txt'" } },
        required: ["path"],
      },
      untrusted: true, // file contents can contain hidden instructions ("prompt injection")
      private: true, // ...and are the user's data: after reading, the web needs approval (exfiltration)
      run({ path: rel }: { path: string }) {
        const target = safePath(WORKSPACE, rel); // refuses '../../.ssh/id_rsa' and symlink escapes
        try {
          return fs.readFileSync(target, "utf8");
        } catch {
          throw new Error(`cannot read '${rel}'. Does it exist?`);
        }
      },
    })
    .register({
      name: "get_time",
      description: "Get the current date and time. Optionally pass an IANA timezone like 'Asia/Kolkata'.",
      parameters: {
        type: "object",
        properties: { timezone: { type: "string", description: "IANA timezone, default: the computer's own" } },
      },
      run({ timezone }: { timezone?: string }) {
        try {
          return new Date().toLocaleString("en-IN", { timeZone: timezone, dateStyle: "full", timeStyle: "long" });
        } catch {
          throw new Error(`unknown timezone '${timezone}'. Use an IANA name like 'Asia/Kolkata'`);
        }
      },
    })
    // ---- Stage 7: a tool that changes the world, so it ALWAYS needs approval --------------------
    .register({
      name: "write_file",
      description:
        `Create a text file in the ./workspace folder (.txt .md .csv .json only, at most ${MAX_WRITE_CHARS} characters). ` +
        "The user is asked to approve every write. Fails if the file exists unless overwrite is true; " +
        "only set overwrite when the user asked to replace it.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "e.g. 'summary.md'" },
          content: { type: "string", description: "The full file content" },
          overwrite: { type: "boolean", description: "Replace an existing file (default false)" },
        },
        required: ["path", "content"],
      },
      approval: () => "Writes a file to your disk.",
      preview: ({ path: rel, content, overwrite }: { path: string; content: string; overwrite?: boolean }) => {
        let exists = false;
        try { exists = fs.existsSync(safePath(WORKSPACE, rel)); } catch { /* invalid path: run() will reject it */ }
        const verb = exists ? (overwrite ? "⚠ REPLACES the existing file" : "file exists; will FAIL unless overwrite") : "Creates a new file";
        return `${verb}: workspace/${rel}  (${content.length} characters)\n──────────\n${content}`;
      },
      run({ path: rel, content, overwrite }: { path: string; content: string; overwrite?: boolean }) {
        if (!WRITE_EXT.has(path.extname(rel).toLowerCase())) throw new Error(`only ${[...WRITE_EXT].join(" ")} files can be written`);
        if (path.basename(rel).startsWith(".")) throw new Error("hidden files cannot be written");
        if (content.length > MAX_WRITE_CHARS) throw new Error(`content too long (${content.length} chars, max ${MAX_WRITE_CHARS})`);
        fs.mkdirSync(WORKSPACE, { recursive: true });
        const target = safePath(WORKSPACE, rel);
        const exists = fs.existsSync(target);
        if (exists && !overwrite) throw new Error(`'${rel}' already exists. Set overwrite: true only if the user wants it replaced`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        safePath(WORKSPACE, rel); // re-check now that the directories exist
        const tmp = `${target}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, content, { mode: 0o644 });
        fs.renameSync(tmp, target); // atomic: never a half-written file
        return `Wrote workspace/${rel} (${content.length} characters${exists ? ", replaced the old file" : ""}).`;
      },
    })
    // ---- Stage 5: memory tools ------------------------------------------------------------
    .register({
      name: "remember",
      description:
        "Save one short, lasting fact for future conversations (a preference, a name, a decision). " +
        "One fact per call, under 500 characters. Never save passwords, keys or card numbers.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "The fact, written so it makes sense on its own, e.g. 'User prefers vegetarian food'" },
          tags: { type: "array", description: "Up to 5 short keywords, e.g. ['food','preference']" },
        },
        required: ["text"],
      },
      // Memory outlives the run, so a poisoned note keeps attacking later runs. Plain chat is fine; once this run
      // has READ untrusted content (files), saving to memory needs a human. Gate by situation, not blanket.
      approval: (_args, ctx) =>
        ctx.run?.tainted ? "This run has read file content, which could contain hidden instructions. Saving to long-term memory needs your approval." : null,
      preview: ({ text, tags }: { text: string; tags?: string[] }) => `Save to long-term memory:\n${text}${tags?.length ? `\ntags: ${tags.join(", ")}` : ""}`,
      run({ text, tags }: { text: string; tags?: unknown }) {
        const { memory: m, created } = memory.add(text, { tags, source: "agent" });
        return created ? `Saved memory ${m.id}: ${m.text}` : `Already remembered as ${m.id}: ${m.text}`;
      },
    })
    .register({
      name: "recall",
      description:
        "Search saved memories by keywords. Relevant notes are already shown to you at the start of a run; " +
        "use this for anything else you suspect was saved earlier.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords to look for" },
          limit: { type: "integer", description: "Max results, default 5" },
        },
        required: ["query"],
      },
      private: true,
      run({ query, limit }: { query: string; limit?: number }) {
        const found = memory.search(query, Math.min(Math.max(limit ?? 5, 1), 10));
        return found.length ? found.map((m) => `[${m.id}] ${m.text}`).join("\n") : "No matching memories.";
      },
    })
    .register({
      name: "forget",
      description: "Delete a saved memory by its id (like 'm_1a2b3c4d'). Use when the user says a fact is wrong or asks you to forget it.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Memory id from recall or the notes list" } },
        required: ["id"],
      },
      run({ id }: { id: string }) {
        if (!memory.remove(id)) throw new Error(`no memory with id '${id}'`);
        return `Forgot ${id}.`;
      },
    });
  // ---- Stage 10: the web (off with web:false). web_search exists only if TAVILY_API_KEY is set. ----
  if (opts.web !== false) for (const t of webTools({ ...opts.web, tavilyKey: opts.web && "tavilyKey" in opts.web ? opts.web.tavilyKey : process.env.TAVILY_API_KEY || undefined })) reg.register(t);
  // ---- Stage 11: read-only calendar. Present only if configured (CALENDAR_ICS_URL) or injected; calendar:false turns it off. ----
  if (opts.calendar || (opts.calendar === undefined && process.env.CALENDAR_ICS_URL)) for (const t of calendarTools(opts.calendar || {})) reg.register(t);
  // ---- Stage 15: connectors (GitHub, Slack…). Each exists only if its env vars are set; connectors:false turns all off. ----
  if (opts.connectors !== false) for (const t of connectorTools(opts.connectors || {})) reg.register(t);
  // ---- Stage 6: planner + sub-agents. Workers get SUBSETS of the tools above, never these two. ----
  for (const t of orchestrationTools(reg)) reg.register(t);
  return reg;
}

// Defaults used by the CLI and the server. MEMORY_FILE lets you keep separate brains.
export const memory = new MemoryStore(path.resolve(process.env.MEMORY_FILE ?? "memory/memories.json"));
export const registry = buildRegistry(memory);
