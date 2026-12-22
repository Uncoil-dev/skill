import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { parseTranscript } from "../src/parse.mjs";
import { scrub, turnSpans } from "../src/send.mjs";
import { run } from "../src/hook.mjs";

const fixture = join(import.meta.dirname, "fixtures", "basic.jsonl");
const base = { apiKey: "uncoil_sk_live_x", host: "https://eu.cloud.uncoil.dev", enabled: true, tags: [], content: "full", maxChars: 100, debug: false };

test("parses turns, tool calls and token use without double counting", () => {
  const { sessionId, turns } = parseTranscript(readFileSync(fixture, "utf8"));
  assert.equal(sessionId, "sess-1");
  assert.equal(turns.length, 2);
  assert.equal(turns[0].done, true);
  assert.equal(turns[1].done, false);
  assert.equal(turns[0].model, "gpt-5.4");
  assert.deepEqual([turns[0].inputTokens, turns[0].outputTokens], [100, 20]);
  assert.equal(turns[0].tools[0].error, "exit code 2");
  assert.deepEqual(turns[0].tools[0].input, { command: ["ls"] });
});

test("builds model, tool and end spans that share one run", () => {
  const session = parseTranscript(readFileSync(fixture, "utf8"));
  const spans = turnSpans(session, session.turns[0], { ...base, environment: "dev" });
  assert.deepEqual(spans.map((s) => s.spanType), ["llm_call", "tool_call", "run_end"]);
  assert.equal(new Set(spans.map((s) => s.runId)).size, 1);
  assert.equal(spans[1].parentSpanId, spans[0].spanId);
  assert.equal(spans[1].errorType, "tool_error");
  assert.equal(spans[0].environment, "dev");
});

test("sends the cached part of the input, so it is not priced as new input", () => {
  const line = (type, payload) => JSON.stringify({ timestamp: "2026-06-03T10:00:00.000Z", type, payload });
  const reading = (last, total) => line("event_msg", { type: "token_count", info: { last_token_usage: last, total_token_usage: { total_tokens: total } } });
  const spanOf = (...readings) => {
    const session = parseTranscript([line("session_meta", { id: "s" }), line("event_msg", { type: "task_started", turn_id: "t" }), ...readings].join("\n"));
    return turnSpans(session, session.turns[0], base)[0];
  };
  const tokens = (span) => [span.inputTokens, span.metadata.cacheReadTokens, span.metadata.cacheWriteTokens];

  const two = spanOf(reading({ input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 900, output_tokens: 5 }, 1005), reading({ input_tokens: 1200, cached_input_tokens: 900, cache_write_input_tokens: 200, output_tokens: 5 }, 2210));
  assert.deepEqual(tokens(two), [2200, 900, 1100], "cached tokens stay inside the input count");
  assert.deepEqual(tokens(spanOf(reading({ input_tokens: 50, output_tokens: 5 }, 55))), [50, 0, 0], "older Codex versions report no cache counts");
  assert.deepEqual(tokens(spanOf(reading({ input_tokens: 50, cached_input_tokens: 80, cache_write_input_tokens: 80 }, 55))), [50, 50, 0], "the cached part is never more than the input");
});

test("sends only finished turns, and never sends a turn twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture }, config, { fetchImpl });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, "https://eu.cloud.uncoil.dev/api/ingest");
  assert.equal(calls[0].auth, "Bearer uncoil_sk_live_x");
  await run({ transcript_path: fixture }, config, { fetchImpl });
  assert.equal(calls.length, 3);
});

test("a rejected turn is retried on the next run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  let status = 400;
  let count = 0;
  const fetchImpl = async () => ({ ok: status === 200, status, count: count++ });
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture }, config, { fetchImpl });
  status = 200;
  const before = count;
  await run({ transcript_path: fixture }, config, { fetchImpl });
  assert.equal(count - before, 3);
});

test("config reads the project file and lets env win; region comes from the key", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const cwd = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(home, "x"), "");
  const env = { UNCOIL_API_KEY: "uncoil_sk_live_us_abc" };
  assert.equal(loadConfig({ env, cwd, home }).host, "https://us.cloud.uncoil.dev");
  assert.equal(loadConfig({ env: { ...env, UNCOIL_CODEX_ENABLED: "false" }, cwd, home }).enabled, false);
  assert.equal(loadConfig({ env: { UNCOIL_HOST: "https://x.test/" }, cwd, home }).host, "https://x.test");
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

test("sends no prompt, answer or tool text unless full content is turned on", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const cwd = mkdtempSync(join(tmpdir(), "proj-"));
  assert.equal(loadConfig({ env: {}, cwd, home }).content, "redacted");
  assert.equal(loadConfig({ env: { UNCOIL_CODEX_CONTENT: "full" }, cwd, home }).content, "full");
  const session = parseTranscript(readFileSync(fixture, "utf8"));
  const spans = turnSpans(session, session.turns[0], { ...base, content: "redacted" });
  const sent = JSON.stringify(spans);
  for (const text of ["List the files", "ls: boom", '\\"ls\\"']) assert.ok(!sent.includes(text), text);
  assert.equal(spans[0].input, "[hidden: 14 characters]");
  assert.equal(spans[1].toolName, "exec_command");
  assert.equal(spans[1].errorMessage, "exit code 2");
  assert.deepEqual([spans[0].modelId, spans[0].inputTokens], ["gpt-5.4", 100]);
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

test("a rate limit stops sending until Uncoil's wait is over, then only the unsent spans go", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  let clock = 1_000_000;
  let refuse = true;
  const sent = [];
  const fetchImpl = async (url, init) => {
    const span = JSON.parse(init.body);
    if (refuse && sent.length >= 1) return { ok: false, status: 429, headers: new Headers({ "retry-after": "30" }) };
    sent.push(span.spanId);
    return { ok: true, status: 202 };
  };
  const deps = { fetchImpl, now: () => clock };
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture }, config, deps);
  assert.equal(sent.length, 1);
  refuse = false;
  await run({ transcript_path: fixture }, config, deps);
  assert.equal(sent.length, 1, "nothing is sent while Uncoil asked to wait");
  clock += 30_000;
  await run({ transcript_path: fixture }, config, deps);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 3, "no span is sent twice");
});
