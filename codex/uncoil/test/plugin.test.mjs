import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { parseTranscript } from "../src/parse.mjs";
import { scrub, shown, turnSpans } from "../src/send.mjs";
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

test("keys without a name next to them, sign-in headers and command passwords are replaced, also at the cut", () => {
  // Joined here, so no scanner takes these made-up values for real ones.
  const value = ["Zq7x9Kp2mVw", "8RtY4nLb6HcD"].join("");
  const samples = [
    `redis://:${value}@cache:6379`, `postgres://app:ab@${value}@db/x`, `https://${value}@github.com/a/b`,
    `${"sk"}_live_${value}`, `${"whsec"}_${value}`, `${"npm"}_${value}abcdefghijklm`, `${"AIza"}${value}abcdefghijkl`,
    `${"eyJ"}hbGciOiJIUzI1NiJ9.eyJzdWIiOjF9.${value}`, `https://hooks.slack.com/${"services"}/T0/B0/${value}`,
    `authorization: bearer ${value}`, `x-api-key: ${value}`, `Cookie: theme=dark; sid=${value}`,
    `curl -u "ann:${value}" https://x`, `deploy --password "${value}"`, `--password ${value}`, JSON.stringify(["deploy", "--api-key", value]), `mysql -u root -p${value} shop`, `curl -d '{"password": "${value}"}' https://x`,
    `SG.${value}.${value}`, `lin_api_${value}${value}`, `ntn_${value}${value}`, `tvly-dev-${value}a`, `pplx-${value}${value}`,
    `r8_${value}${value}`.slice(0, 40), `figd_${value}${value}`, `re_abcdefg1_${value}a`.slice(0, 36), `bot123456789:AA${value}abcdefghij/getMe`, `AccountKey=${value}==;x`,
  ];
  for (const sample of samples) {
    assert.ok(!scrub(sample).includes(value), sample);
    assert.ok(!scrub(JSON.stringify({ command: sample })).includes(value), sample);
  }
  const settings = { content: "full", maxChars: 1000 };
  const key = `-----BEGIN PRIVATE KEY-----\n${`${value}${value}\n`.repeat(40)}-----END PRIVATE KEY-----`;
  assert.ok(!shown(`${"a ".repeat(400)}${key}`, settings).includes(value), "a key that is cut off");
  const whole = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(500)}\n-----END PRIVATE KEY-----`;
  assert.ok(!shown(`${whole} ${"a ".repeat(300)}https://x:${value}@h ${"b".repeat(2000)}`, settings).includes(value.slice(0, 6)), "a password at the cut");
  for (const plain of ["npm_config_registry=https://registry.npmjs.org", "docker run -u 1000:1000 node", "mysql database my-project not found", "mysql -h db --port 3306 failed", "error: option --token is missing", "ssh://git@github.com/acme/app", "grep '-----BEGIN PRIVATE KEY-----' src/a.ts"]) assert.equal(scrub(plain), plain);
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
