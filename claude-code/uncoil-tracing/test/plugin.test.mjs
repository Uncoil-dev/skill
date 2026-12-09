import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { parseTranscript } from "../src/parse.mjs";
import { turnSpans } from "../src/send.mjs";
import { run } from "../src/hook.mjs";

const fixture = join(import.meta.dirname, "fixtures", "basic.jsonl");
const base = { apiKey: "uncoil_sk_live_x", host: "https://eu.cloud.uncoil.dev", enabled: true, tags: [], maxChars: 100, debug: false };

test("splits turns at typed prompts and counts each model call's usage once", () => {
  const { sessionId, turns } = parseTranscript(readFileSync(fixture, "utf8"));
  assert.equal(sessionId, "sess-1");
  assert.deepEqual(turns.map((t) => t.prompt), ["Fix the failing test", "Now run lint"]);
  assert.deepEqual(turns.map((t) => t.done), [true, false]);
  const [first] = turns;
  assert.equal(first.calls.length, 2, "subagent lines and meta lines are not part of the turn");
  assert.deepEqual([first.calls[0].inputTokens, first.calls[0].outputTokens], [115, 20]);
  assert.equal(first.calls[0].cacheReadTokens, 100);
  assert.equal(first.answer, "Fixed the import.");
  assert.equal(first.tools[0].error, true);
  assert.equal(first.tools[0].endedAt - first.tools[0].startedAt, 4000);
  assert.deepEqual(first.tools[0].input, { command: "npm test" });
});

test("builds a span per model call and tool call, with tools under the call that made them", () => {
  const session = parseTranscript(readFileSync(fixture, "utf8"));
  const spans = turnSpans(session, session.turns[0], { ...base, environment: "dev" });
  assert.deepEqual(spans.map((s) => s.spanType), ["llm_call", "llm_call", "tool_call", "run_end"]);
  assert.equal(new Set(spans.map((s) => s.runId)).size, 1);
  assert.equal(spans[2].parentSpanId, spans[0].spanId);
  assert.equal(spans[2].errorType, "tool_error");
  assert.equal(spans[2].errorMessage, "1 test failed");
  assert.equal(spans[1].latencyMs, 2000, "the second call starts when the tool result came back");
  assert.ok(spans.every((s) => s.tags.includes("claude-code")));
  assert.equal(spans[0].environment, "dev");
});

test("on Stop it sends every finished turn once, including the last one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  assert.equal(calls.length, 6);
  assert.equal(calls[0].url, "https://eu.cloud.uncoil.dev/api/ingest");
  assert.equal(calls[0].auth, "Bearer uncoil_sk_live_x");
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  assert.equal(calls.length, 6);
});

test("a rejected turn is retried on the next run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  let status = 400;
  let count = 0;
  const fetchImpl = async () => {
    count++;
    return { ok: status === 200, status };
  };
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  status = 200;
  const before = count;
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  assert.equal(count - before, 6);
});

test("nothing is sent without a key or when turned off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  let count = 0;
  const fetchImpl = async () => ({ ok: true, status: 200, n: count++ });
  await run({ transcript_path: fixture }, { ...base, apiKey: "", stateDir: dir }, { fetchImpl });
  await run({ transcript_path: fixture }, { ...base, enabled: false, stateDir: dir }, { fetchImpl });
  assert.equal(count, 0);
});

test("config reads ~/.claude/uncoil.json settings, lets env win and takes the region from the key", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const cwd = mkdtempSync(join(tmpdir(), "proj-"));
  const env = { UNCOIL_API_KEY: "uncoil_sk_live_us_abc" };
  assert.equal(loadConfig({ env, cwd, home }).host, "https://us.cloud.uncoil.dev");
  assert.equal(loadConfig({ env: { ...env, UNCOIL_CLAUDE_CODE_ENABLED: "false" }, cwd, home }).enabled, false);
  assert.equal(loadConfig({ env: { UNCOIL_HOST: "https://x.test/" }, cwd, home }).host, "https://x.test");
  assert.equal(loadConfig({ env, cwd, home }).stateDir, join(home, ".claude", "uncoil-state"));
});

test("tags spans with the repo folder so spend can be split by repo", () => {
  const root = mkdtempSync(join(tmpdir(), "shop-api-"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const repo = loadConfig({ env: {}, cwd: join(root, "src", "lib"), home }).repo;
  assert.equal(repo, root.split(/[\\/]/).at(-1), "named after the folder that holds .git");
  assert.equal(loadConfig({ env: { UNCOIL_REPO: "billing" }, cwd: root, home }).repo, "billing");
  assert.equal(loadConfig({ env: { UNCOIL_REPO: "" }, cwd: root, home }).repo, "", "an empty value turns the tag off");
  const session = parseTranscript(readFileSync(fixture, "utf8"));
  const tagged = turnSpans(session, session.turns[0], { ...base, repo: "billing" });
  assert.ok(tagged.every((span) => span.tags.includes("repo:billing")));
  assert.ok(turnSpans(session, session.turns[0], base).every((span) => !span.tags.some((tag) => tag.startsWith("repo:"))));
});
