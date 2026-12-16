import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSpans, errorLine, flushSession, loadConfig, scrub } from "../uncoil.js";

const config = (extra = {}) => ({ apiKey: "uncoil_sk_live_k", host: "https://eu.cloud.uncoil.dev", enabled: true, content: "full", tags: ["app"], maxChars: 50, stateFile: join(mkdtempSync(join(tmpdir(), "oc-")), "state.json"), ...extra });

const messages = [
  { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "fix the bug" }] },
  {
    info: { id: "a1", role: "assistant", parentID: "u1", modelID: "claude-x", providerID: "anthropic", cost: 0.02, tokens: { input: 10, output: 5 }, time: { created: 1000, completed: 3000 } },
    parts: [
      { type: "tool", tool: "bash", callID: "t1", state: { status: "completed", input: { cmd: "ls" }, output: "a.txt", time: { start: 1100, end: 1500 } } },
      { type: "tool", tool: "edit", callID: "t2", state: { status: "error", input: {}, error: "no such file", time: { start: 1600, end: 1700 } } },
      { type: "text", text: "Done." },
    ],
  },
  { info: { id: "a2", role: "assistant", parentID: "u1", time: { created: 3100 } }, parts: [] },
];

test("groups replies by prompt and builds model, tool and end spans", () => {
  const [run] = buildSpans("s1", messages, config());
  assert.deepEqual(run.spans.map((s) => s.spanType), ["llm_call", "tool_call", "tool_call", "run_end"]);
  assert.equal(run.spans[0].modelId, "claude-x");
  assert.equal(run.spans[0].costUsd, 0.02);
  assert.equal(run.spans[2].errorMessage, "no such file");
  assert.equal(run.spans[1].parentSpanId, run.spans[0].spanId);
  assert.ok(run.spans.every((s) => s.runId === run.spans[0].runId));
  assert.ok(run.spans[0].tags.includes("opencode"));
});

test("an unfinished reply is not sent", () => {
  const unfinished = [messages[0], messages[2]];
  assert.equal(buildSpans("s1", unfinished, config()).length, 0);
});

test("session.idle sends the new replies once", async () => {
  const calls = [];
  const fetchImpl = async (_url, init) => (calls.push(JSON.parse(init.body)), { ok: true, status: 200 });
  const client = { session: { messages: async () => ({ data: messages }) } };
  const cfg = config();
  await flushSession("s1", client, cfg, { fetchImpl });
  assert.equal(calls.length, 4);
  await flushSession("s1", client, cfg, { fetchImpl });
  assert.equal(calls.length, 4);
});

test("stays off without a key and honours the off switch", async () => {
  const home = mkdtempSync(join(tmpdir(), "h-"));
  assert.equal(loadConfig({ env: {}, home }).apiKey, "");
  assert.equal(loadConfig({ env: { UNCOIL_API_KEY: "uncoil_sk_live_us_z", UNCOIL_OPENCODE_ENABLED: "false" }, home }).enabled, false);
  assert.equal(loadConfig({ env: { UNCOIL_API_KEY: "uncoil_sk_live_us_z" }, home }).host, "https://us.cloud.uncoil.dev");
  // Isolate both environment keys and saved CLI credentials from the developer's profile.
  const plugin = new URL("../uncoil.js", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { UncoilPlugin } from ${JSON.stringify(plugin)};
    assert.deepEqual(await UncoilPlugin({}, {}), {});
  `], { env: { HOME: home, USERPROFILE: home } });
});

test("sends no prompt, answer or tool text unless full content is turned on", () => {
  const home = mkdtempSync(join(tmpdir(), "h-"));
  assert.equal(loadConfig({ env: {}, home }).content, "redacted");
  assert.equal(loadConfig({ env: { UNCOIL_OPENCODE_CONTENT: "full" }, home }).content, "full");
  const [run] = buildSpans("s1", messages, config({ content: "redacted" }));
  const sent = JSON.stringify(run.spans);
  for (const text of ["fix the bug", "a.txt", "Done.", "ls"]) assert.ok(!sent.includes(text), text);
  assert.equal(run.spans[0].input, "[hidden: 11 characters]");
  assert.equal(run.spans[1].toolName, "bash");
  assert.equal(run.spans[2].errorMessage, "no such file", "a failed step keeps its first error line so it can be fixed");
  assert.equal(errorLine("open /home/kris/app/x for dev@acme.io: sk-proj-abcdefghijklmnop1234\nmore"), "open ~/app/x for [email]: [secret]");
  assert.equal(run.spans[2].errorType, "tool_error");
  assert.deepEqual([run.spans[0].modelId, run.spans[0].inputTokens], ["claude-x", 10]);
});

test("full content still replaces keys, tokens and passwords with [secret]", () => {
  const out = scrub("OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234 and Bearer eyJhbGciOiJIUzI1NiJ9.abc for 12 tokens");
  assert.equal(out, "OPENAI_API_KEY=[secret] and Bearer [secret] for 12 tokens");
});

test("secret patterns cover JSON and quoted shell input, leave ordinary words alone and stay fast", () => {
  const out = scrub([
    JSON.stringify({ password: "hunter2", command: 'export DB_PASSWORD="p@ss word" && curl -H "Authorization: Bearer abc.def-123456789xyz" x' }),
    "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG and postgres://app:p/w@db.internal/app",
    "skip_validation_checks skills-directory-name: Basic authentication is required, api_key=12345678",
  ].join("\n"));
  for (const secret of ["hunter2", "p@ss", "abc.def", "wJalr", "p/w", "12345678"]) assert.ok(!out.includes(secret), secret);
  assert.match(out, /skip_validation_checks skills-directory-name: Basic authentication is required/);
  const started = Date.now();
  scrub("TOKEN".repeat(50000));
  assert.ok(Date.now() - started < 500, "long input stays fast");
});
