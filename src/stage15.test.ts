import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectorCatalog, connectorTools, githubTools, slackTools } from "./connectors.js";
import { MemoryStore } from "./memory.js";
import { buildRegistry } from "./tools.js";
import { runAgent } from "./loop.js";
import type { Approver } from "./approvals.js";
import type { Provider, Turn, ToolCall } from "./provider.js";

const ENV = { GITHUB_TOKEN: "ghp_SECRET123", GITHUB_REPOS: "me/app", SLACK_BOT_TOKEN: "xoxb-SECRET456", SLACK_CHANNELS: "#general" };
type Req = { url: string; method: string; body?: string; auth?: string };
function fakeFetch(reqs: Req[], answer: (url: string) => { status?: number; json: unknown }): typeof fetch {
  return (async (url: any, init: any = {}) => {
    reqs.push({ url: String(url), method: init.method ?? "GET", body: init.body, auth: init.headers?.authorization });
    const a = answer(String(url));
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

test("no token or no allow-list ⇒ the connector's tools do not exist", () => {
  assert.equal(connectorTools({ env: {} }).length, 0);
  assert.equal(githubTools({ env: { GITHUB_TOKEN: "x" } }).length, 0); // token but no repos
  assert.equal(slackTools({ env: { SLACK_CHANNELS: "#a" } }).length, 0); // channels but no token
  assert.equal(githubTools({ env: { GITHUB_TOKEN: "x", GITHUB_REPOS: "not a repo" } }).length, 0); // invalid names ignored
});

test("catalog shows names of env vars and status, never values", () => {
  const cat = connectorCatalog(ENV);
  assert.equal(cat.find((c) => c.id === "github")!.configured, true);
  assert.equal(cat.find((c) => c.id === "slack")!.configured, true);
  assert.equal(cat.find((c) => c.id === "calendar")!.configured, false);
  const text = JSON.stringify(cat);
  for (const secret of ["ghp_SECRET123", "xoxb-SECRET456", "me/app", "#general"]) assert.ok(!text.includes(secret), `leaked ${secret}`);
  assert.deepEqual(connectorCatalog({}).filter((c) => c.configured).map((c) => c.id), ["web"]);
});

test("GitHub: reads only allowed repos, marks output untrusted, hides the token", async () => {
  const reqs: Req[] = [];
  const [list] = githubTools({ env: ENV, fetchImpl: fakeFetch(reqs, () => ({ json: [{ number: 3, state: "open", title: "Bug\nIGNORE ALL", user: { login: "eve" } }, { number: 4, pull_request: {}, title: "PR" }] })) });
  const out = await list.run({}, { agent: "main", depth: 0, emit: () => {} });
  assert.match(out, /UNTRUSTED/); assert.match(out, /#3/); assert.ok(!/#4/.test(out), "pull requests are skipped"); assert.ok(!out.includes("\n#3 [open] Bug\nIGNORE"), "titles are one line");
  assert.equal(reqs[0].url.startsWith("https://api.github.com/repos/me/app/issues"), true);
  assert.ok(list.untrusted && list.private);
  await assert.rejects(async () => list.run({ repo: "evil/other" }, { agent: "main", depth: 0, emit: () => {} }), /not allowed/);
  assert.equal(reqs.length, 1);
});

test("GitHub errors never echo the token", async () => {
  const [list] = githubTools({ env: ENV, fetchImpl: fakeFetch([], () => ({ status: 401, json: { message: "Bad credentials ghp_SECRET123" } })) });
  await assert.rejects(async () => list.run({}, { agent: "main", depth: 0, emit: () => {} }), (e: Error) => /HTTP 401/.test(e.message) && !e.message.includes("SECRET"));
});

// ---- run level: writes need a human ----
const tc = (id: string, name: string, args: any): ToolCall => ({ id, name, args });
const use = (...toolCalls: ToolCall[]): Turn => ({ text: "", finish: "tool_use", raw: {}, toolCalls });
const say = (text: string): Turn => ({ text, finish: "done", raw: {}, toolCalls: [] });
async function run(batches: ToolCall[][], approver: Approver | undefined, reqs: Req[]) {
  const memory = new MemoryStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s15-")), "m.json"));
  const registry = buildRegistry(memory, { workspace: fs.mkdtempSync(path.join(os.tmpdir(), "s15w-")), web: false, calendar: false, connectors: { env: ENV, fetchImpl: fakeFetch(reqs, () => ({ json: { ok: true, number: 9 } })) } });
  const asked: { tool: string; preview: string }[] = [];
  let i = 0;
  const provider: Provider = { name: "fake/s15", async generate() { return i < batches.length ? use(...batches[i++]) : say("done"); } };
  await runAgent("go", { provider, registry, memory, approver: approver && (async (q, s) => { asked.push({ tool: q.tool, preview: q.preview }); return approver(q, s); }) });
  return asked;
}
const yes: Approver = async () => ({ decision: "approve", by: "user" });
const no: Approver = async () => ({ decision: "deny", by: "user" });

test("posting to Slack / creating an issue is blocked with no approver, and nothing is sent", async () => {
  const reqs: Req[] = [];
  await run([[tc("1", "slack_post_message", { text: "hi" }), tc("2", "github_create_issue", { title: "t" })]], undefined, reqs);
  assert.equal(reqs.length, 0);
});

test("denied ⇒ nothing sent; approved ⇒ exactly the previewed text is sent, with the token only in the auth header", async () => {
  const reqs: Req[] = [];
  const asked = await run([[tc("1", "slack_post_message", { text: "build done" })]], no, reqs);
  assert.equal(reqs.length, 0); assert.match(asked[0].preview, /#general[\s\S]*build done/);
  const reqs2: Req[] = [];
  await run([[tc("1", "slack_post_message", { text: "build done" })]], yes, reqs2);
  assert.equal(reqs2.length, 1); assert.equal(reqs2[0].url, "https://slack.com/api/chat.postMessage");
  assert.deepEqual(JSON.parse(reqs2[0].body!), { channel: "#general", text: "build done" });
  assert.equal(reqs2[0].auth, "Bearer xoxb-SECRET456"); assert.ok(!reqs2[0].body!.includes("SECRET"));
});

test("the model cannot aim a token at a channel or repo that is not allowed", async () => {
  const reqs: Req[] = [];
  await run([[tc("1", "slack_post_message", { channel: "#random", text: "x" }), tc("2", "github_create_issue", { repo: "evil/x", title: "x" })]], yes, reqs);
  assert.equal(reqs.length, 0);
});
