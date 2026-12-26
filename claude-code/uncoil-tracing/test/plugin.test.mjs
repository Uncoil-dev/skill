import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { parseTranscript } from "../src/parse.mjs";
import { errorLine, id, scrub, shown, turnSpans } from "../src/send.mjs";
import { run } from "../src/hook.mjs";
import { rememberContent } from "../src/content.mjs";

const fixture = join(import.meta.dirname, "fixtures", "basic.jsonl");
const base = { apiKey: "uncoil_sk_live_x", host: "https://eu.cloud.uncoil.dev", enabled: true, tags: [], content: "full", maxChars: 100, debug: false };

/** Acts as if a hook had run for every turn in the file with this content setting. */
function rememberTurns(stateDir, transcript, content = "full") {
  for (const turn of parseTranscript(readFileSync(transcript, "utf8")).turns) rememberContent(join(stateDir, `${id(transcript)}.json.content`), turn.id, content);
}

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
  rememberTurns(dir, fixture);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  assert.equal(calls.length, 7);
  assert.equal(calls[0].url, "https://eu.cloud.uncoil.dev/api/ingest");
  assert.equal(calls[0].auth, "Bearer uncoil_sk_live_x");
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  assert.equal(calls.length, 7);
});

test("both hooks run when ~/.claude is a link to another folder", async () => {
  const home = mkdtempSync(join(tmpdir(), "uncoil-"));
  symlinkSync(join(import.meta.dirname, ".."), join(home, "linked"), "junction");
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    response.writeHead(400).end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const { UNCOIL_API_KEY, UNCOIL_CLAUDE_CODE_ENABLED, ...rest } = process.env;
  const start = (script, env, input) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [join(home, "linked", "src", script)], { cwd: home, env: { ...rest, HOME: home, USERPROFILE: home, UNCOIL_HOST: `http://127.0.0.1:${server.address().port}`, ...env }, stdio: ["pipe", "ignore", "ignore"] });
      child.on("close", resolve);
      child.stdin.end(JSON.stringify({ cwd: home, ...input }));
    });
  await start("connect.mjs", {}, {});
  assert.deepEqual(asked, ["/api/cli/login/start"]);
  await start("hook.mjs", { UNCOIL_API_KEY: "k" }, { transcript_path: fixture, hook_event_name: "Stop" });
  assert.ok(asked.includes("/api/ingest"));
});

test("a rejected turn is retried on the next run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  rememberTurns(dir, fixture);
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
  assert.equal(count - before, 7);
});

test("a turn made with hidden text stays hidden when full text is turned on before it is sent, and the other way round", async () => {
  const line = (uuid, extra) => `${JSON.stringify({ uuid, sessionId: "s", timestamp: "2026-12-01T10:00:00.000Z", ...extra })}\n`;
  const turn = (name) => line(`${name}-u`, { type: "user", message: { role: "user", content: `PROMPT-${name}` } }) + line(`${name}-a`, { type: "assistant", message: { id: `m-${name}`, role: "assistant", model: "claude-sonnet-4-6", stop_reason: "end_turn", content: [{ type: "text", text: `ANSWER-${name}` }], usage: { input_tokens: 1, output_tokens: 1 } } });
  for (const [from, to] of [["redacted", "full"], ["full", "redacted"], ["full", "full"]]) {
    const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
    const path = join(stateDir, "s.jsonl");
    const sent = [];
    let status = 400;
    const fetchImpl = async (url, init) => {
      if (status === 202) sent.push(init.body);
      return { ok: status === 202, status };
    };
    writeFileSync(path, turn("a"));
    await run({ transcript_path: path, hook_event_name: "Stop" }, { ...base, stateDir, content: from }, { fetchImpl });
    status = 202;
    writeFileSync(path, turn("a") + turn("b"));
    await run({ transcript_path: path, hook_event_name: "Stop" }, { ...base, stateDir, content: to }, { fetchImpl });
    assert.equal(sent.length, 4);
    assert.equal(/(PROMPT|ANSWER)-a/.test(sent.join()), from === "full" && to === "full", `${from} to ${to}`);
    assert.equal(/(PROMPT|ANSWER)-b/.test(sent.join()), to === "full");
  }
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

test("tags spans with the GitHub owner/name from the origin remote so a fix opens in the right clone", () => {
  const root = mkdtempSync(join(tmpdir(), "web-"));
  mkdirSync(join(root, ".git"));
  const home = mkdtempSync(join(tmpdir(), "home-"));
  writeFileSync(join(root, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:Acme/support-bot.git\n');
  assert.equal(loadConfig({ env: {}, cwd: root, home }).github, "Acme/support-bot");
  writeFileSync(join(root, ".git", "config"), '[remote "origin"]\n\turl = https://token@github.com/acme/web\n');
  assert.equal(loadConfig({ env: {}, cwd: root, home }).github, "acme/web");
  writeFileSync(join(root, ".git", "config"), '[remote "origin"]\n\turl = https://gitlab.com/acme/web.git\n');
  assert.equal(loadConfig({ env: {}, cwd: root, home }).github, "");
  const session = parseTranscript(readFileSync(fixture, "utf8"));
  assert.ok(turnSpans(session, session.turns[0], { ...base, github: "acme/web" }).every((span) => span.tags.includes("github:acme/web")));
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
  assert.equal(loadConfig({ env: { UNCOIL_CLAUDE_CODE_CONTENT: "full" }, cwd, home }).content, "full");
  const session = parseTranscript(readFileSync(fixture, "utf8"));
  const spans = turnSpans(session, session.turns[0], { ...base, content: "redacted" });
  const sent = JSON.stringify(spans);
  for (const text of ["Fix the failing test", "Fixed the import.", "npm test"]) assert.ok(!sent.includes(text), text);
  assert.equal(spans.at(-1).input, "[hidden: 20 characters]");
  assert.equal(spans[2].toolName, "Bash");
  assert.match(spans[2].errorMessage, /^npm failed: /, "a failed step keeps its first error line so it can be fixed");
  assert.deepEqual([spans[0].modelId, spans[0].inputTokens], [session.turns[0].calls[0].model, 115]);
});

test("a hidden failed step says which program failed, how, and its cleaned first error line", () => {
  const failure = (name, input, output) => ({ calls: [{ id: "c1", model: "m", toolIds: ["t1"], text: "" }], tools: [{ id: "t1", callId: "c1", name, input, output, error: true }], prompt: "p", answer: "" });
  const message = (name, input, output) => turnSpans({ sessionId: "s" }, failure(name, input, output), { ...base, content: "redacted" })[1].errorMessage;
  assert.equal(message("Bash", { command: "cd /repo && FOO=1 npx tsc --noEmit" }, "Exit code 2\nsrc/a.ts(3,1): error TS2304"), "npx exited with code 2: src/a.ts(3,1): error TS2304");
  assert.equal(message("Bash", { command: "date; timeout 180 claude -p hi; ls ~/.cache" }, "Exit code 2"), "ls exited with code 2", "the shell reports the last command's exit code");
  assert.equal(message("Bash", { command: "git push" }, "Permission for this action was denied by the classifier"), "git was not allowed to run");
  assert.equal(message("Read", { file_path: "/x" }, "File does not exist."), "Read returned an error: File does not exist.");
  assert.equal(
    message("Bash", { command: "ls src/app" }, "Exit code 2\nls: cannot access '/home/kris/repo/src/app': No such file or directory"),
    "ls exited with code 2: ls: cannot access '~/repo/src/app': No such file or directory",
  );
  assert.equal(message("Bash", { command: "curl x" }, "Exit code 1\nfailed for dev@acme.io with sk-proj-abcdefghijklmnop1234"), "curl exited with code 1: failed for [email] with [secret]");
  assert.equal(message("Bash", { command: "npm test" }, `Exit code 1\n${"x".repeat(300)}`).length, "npm exited with code 1: ".length + 203);
});

test("full content still replaces keys, tokens and passwords with [secret]", () => {
  const text = [
    "export OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234",
    "token ghp_abcdefghijklmnopqrstuvwxyz0123",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def",
    'DB_PASSWORD: "hunter2 hunter2"',
    "postgres://app:s3cret@db.internal:5432/app",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    "the tokenizer counts 12 tokens, max_tokens: 4096",
  ].join("\n");
  const out = scrub(text);
  for (const secret of ["sk-proj-abc", "ghp_abc", "eyJhbGci", "hunter2", "s3cret", "MIIEow"]) assert.ok(!out.includes(secret), secret);
  assert.match(out, /OPENAI_API_KEY=\[secret\]/);
  assert.match(out, /postgres:\/\/app:\[secret\]@db\.internal/);
  assert.match(out, /the tokenizer counts 12 tokens, max_tokens: 4096/);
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
    assert.ok(!errorLine(`Error: ${sample}`).includes(value), sample);
  }
  const settings = { content: "full", maxChars: 1000 };
  const key = `-----BEGIN PRIVATE KEY-----\n${`${value}${value}\n`.repeat(40)}-----END PRIVATE KEY-----`;
  assert.ok(!shown(`${"a ".repeat(400)}${key}`, settings).includes(value), "a key that is cut off");
  const whole = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(500)}\n-----END PRIVATE KEY-----`;
  assert.ok(!shown(`${whole} ${"a ".repeat(300)}https://x:${value}@h ${"b".repeat(2000)}`, settings).includes(value.slice(0, 6)), "a password at the cut");
  for (const plain of ["npm_config_registry=https://registry.npmjs.org", "docker run -u 1000:1000 node", "mysql database my-project not found", "mysql -h db --port 3306 failed", "error: option --token is missing", "ssh://git@github.com/acme/app", "grep '-----BEGIN PRIVATE KEY-----' src/a.ts"]) assert.equal(scrub(plain), plain);
});

test("with no key, session start opens a browser sign-in and saves the approved key for later turns", async () => {
  const { startConnect, finishConnect } = await import("../src/connect.mjs");
  const { createPublicKey, publicEncrypt, constants } = await import("node:crypto");
  const home = mkdtempSync(join(tmpdir(), "uncoil-connect-"));
  const opened = [];
  let polls = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/start")) {
      assert.equal(body.newProjectName, "my-app");
      return { status: 200, json: async () => ({ deviceCode: "d".repeat(40), verificationUrl: "https://eu.cloud.uncoil.dev/cli/login?code=AB12", expiresAt: Date.now() + 600_000 }) };
    }
    if (++polls === 1) return { status: 200, json: async () => ({ status: "pending" }) };
    const pending = JSON.parse(readFileSync(join(home, ".claude", "uncoil-state", "connect.json"), "utf8"));
    const encryptedKey = publicEncrypt({ key: createPublicKey(pending.privateKey), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from("uncoil_sk_live_eu_new")).toString("base64");
    return { status: 200, json: async () => ({ status: "approved", encryptedKey }) };
  };
  const config = { ...base, apiKey: "", repo: "my-app" };
  const message = await startConnect({ config, home, fetchImpl, open: (url) => opened.push(url), poll: () => {} });
  assert.match(message, /cli\/login\?code=AB12/);
  assert.deepEqual(opened, ["https://eu.cloud.uncoil.dev/cli/login?code=AB12"]);
  assert.match(await startConnect({ config, home, fetchImpl, open: (url) => opened.push(url), poll: () => {} }), /AB12/, "a second session reuses the open sign-in");
  assert.equal(opened.length, 1);

  assert.equal(await finishConnect({ home, fetchImpl, sleep: async () => {} }), "approved");
  assert.equal(loadConfig({ env: {}, cwd: home, home }).apiKey, "uncoil_sk_live_eu_new");
  assert.equal(await startConnect({ config: loadConfig({ env: {}, cwd: home, home }), home, fetchImpl }), undefined, "nothing to do once connected");
  assert.match(await startConnect({ config, home, fetchImpl, open: (url) => opened.push(url), poll: () => {} }), /AB12/);
  assert.equal(opened.length, 1, "a later sign-in shows the link without opening the browser again");
});

test("reads the key from the shared ~/.uncoil/.env that one sign-in writes for every agent", () => {
  const home = mkdtempSync(join(tmpdir(), "uncoil-shared-"));
  mkdirSync(join(home, ".uncoil"));
  writeFileSync(join(home, ".uncoil", ".env"), "UNCOIL_API_KEY=uncoil_sk_live_us_shared\r\nUNCOIL_PROJECT_ID=p1\r\n");
  const config = loadConfig({ env: {}, cwd: home, home });
  assert.equal(config.apiKey, "uncoil_sk_live_us_shared");
  assert.equal(config.host, "https://us.cloud.uncoil.dev");
  assert.equal(loadConfig({ env: { UNCOIL_API_KEY: "uncoil_sk_live_eu_env" }, cwd: home, home }).apiKey, "uncoil_sk_live_eu_env", "the environment still wins");
});

test("a rate limit stops sending until Uncoil's wait is over, then only the unsent spans go", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  rememberTurns(dir, fixture);
  let clock = 1_000_000;
  let refuse = true;
  const sent = [];
  const fetchImpl = async (url, init) => {
    const span = JSON.parse(init.body);
    if (refuse && sent.length >= 2) return { ok: false, status: 429, headers: new Headers({ "retry-after": "30" }) };
    sent.push(span.spanId);
    return { ok: true, status: 202 };
  };
  const config = { ...base, stateDir: dir };
  const deps = { fetchImpl, now: () => clock };
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, deps);
  assert.equal(sent.length, 2);
  refuse = false;
  clock += 10_000;
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, deps);
  assert.equal(sent.length, 2, "nothing is sent while Uncoil asked to wait");
  clock += 30_000;
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, deps);
  assert.equal(sent.length, 7);
  assert.equal(new Set(sent).size, 7, "no span is sent twice");
});

test("reads the turn list that older versions saved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  rememberTurns(dir, fixture);
  let count = 0;
  const fetchImpl = async () => { count++; return { ok: true, status: 202 }; };
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  const [file] = (await import("node:fs")).readdirSync(dir);
  const saved = JSON.parse(readFileSync(join(dir, file), "utf8"));
  writeFileSync(join(dir, file), JSON.stringify(saved.turns));
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  assert.equal(count, 7);
});

// A made-up session on disk, laid out the way Claude Code 2.1 writes it. Each reply costs what its usage says.
const at = (second) => new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + second * 1000).toISOString();
const usage = (input, output, long = 0) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: long, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: long } });
const says = (second, id, tokens, content = [{ type: "text", text: "secret answer" }], extra = {}) => ({ type: "assistant", sessionId: "s1", uuid: `line-${id}`, timestamp: at(second), message: { id, model: "claude-sonnet-5-6", content, usage: tokens, stop_reason: content.some((part) => part.type === "tool_use") ? "tool_use" : "end_turn" }, ...extra });
const uses = (id, name, input = { prompt: "secret task" }) => ({ type: "tool_use", id, name, input });
const returns = (second, id, content = "secret output", extra = {}) => ({ type: "user", sessionId: "s1", uuid: `result-${id}`, timestamp: at(second), message: { content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] } });
const asks = (second, uuid, content = "secret prompt", extra = {}) => ({ type: "user", sessionId: "s1", uuid, timestamp: at(second), message: { content }, ...extra });
const notice = (second, uuid, toolId) => asks(second, uuid, `<task-notification>\n<tool-use-id>${toolId}</tool-use-id>\n<status>completed</status>`, { origin: { kind: "task-notification" } });

function sessionOnDisk() {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-session-"));
  const jsonl = (lines) => lines.map((line) => JSON.stringify(line)).join("\n");
  const path = join(dir, "s1.jsonl");
  const sent = [];
  const config = { ...base, content: "redacted", stateDir: join(dir, "state") };
  return {
    sent,
    path,
    config,
    main: (lines, name = "s1") => writeFileSync(join(dir, `${name}.jsonl`), jsonl(lines)),
    agent: (id, meta, lines, folder = "") => {
      const to = join(dir, "s1", "subagents", folder);
      mkdirSync(to, { recursive: true });
      writeFileSync(join(to, `agent-${id}.jsonl`), jsonl(lines.map((line) => ({ ...line, isSidechain: true, agentId: id }))));
      if (meta) writeFileSync(join(to, `agent-${id}.meta.json`), JSON.stringify(meta));
    },
    remember: () => rememberTurns(config.stateDir, path, config.content),
    summaries: (lines) => {
      const to = join(dir, "s1", "subagents", "model-calls");
      mkdirSync(to, { recursive: true });
      writeFileSync(join(to, "calls.jsonl.record"), jsonl(lines));
    },
    stop: (name = "s1", input = {}) => run({ transcript_path: path.replace("s1.jsonl", `${name}.jsonl`), hook_event_name: "Stop", ...input }, config, { fetchImpl: async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 202 }; } }),
    input: () => sent.reduce((sum, span) => sum + (span.inputTokens ?? 0), 0),
  };
}

test("subagent calls are counted in the run that started them, under the tool call, with their text hidden", async () => {
  const disk = sessionOnDisk();
  disk.main([asks(0, "p1"), says(1, "m1", usage(1000, 10), [uses("t1", "Agent")]), returns(9, "t1"), says(10, "m2", usage(4000, 10))]);
  disk.agent("a1", { toolUseId: "t1", spawnDepth: 1, description: "secret description", agentType: "secret-type" }, [
    asks(2, "ap1", "secret task"),
    says(3, "am1", usage(30000, 10), [uses("at1", "Bash", { command: "npm test" })]),
    returns(4, "at1", "Exit code 1\nboom", { is_error: true }),
    says(5, "am2", usage(20000, 10), [uses("at2", "Agent")]),
    returns(7, "at2"),
    says(8, "am3", usage(10000, 10)),
  ]);
  disk.agent("a2", { toolUseId: "at2", spawnDepth: 2 }, [asks(5.5, "bp1"), says(6, "bm1", usage(40000, 10))]);
  await disk.stop();
  assert.equal(disk.input(), 105000);
  assert.equal(new Set(disk.sent.map((span) => span.runId)).size, 1);
  assert.equal(disk.sent.filter((span) => span.spanType === "run_end").length, 1);
  assert.equal(new Set(disk.sent.map((span) => span.spanId)).size, disk.sent.length);
  const byTokens = (tokens) => disk.sent.find((span) => span.inputTokens === tokens);
  const agentTools = disk.sent.filter((span) => span.toolName === "Agent");
  assert.equal(byTokens(30000).parentSpanId, agentTools[0].spanId);
  assert.equal(byTokens(40000).parentSpanId, agentTools[1].spanId, "a nested subagent sits under the call that started it");
  assert.equal(agentTools[1].parentSpanId, byTokens(20000).spanId);
  assert.equal(byTokens(30000).metadata.subagent, true);
  assert.equal(disk.sent.find((span) => span.toolName === "Bash").errorMessage, "npm exited with code 1: boom");
  assert.ok(!JSON.stringify(disk.sent).includes("secret"));
  await disk.stop();
  assert.equal(disk.input(), 105000, "a second stop sends nothing again");
});

test("a background subagent that ends after its turn is counted in that turn's run, and its notice is not a new turn", async () => {
  const disk = sessionOnDisk();
  const main = [asks(0, "p1"), says(1, "m1", usage(1000, 10), [uses("t1", "Agent")]), returns(2, "t1"), says(3, "m2", usage(2000, 10))];
  const agent = [asks(2, "ap1"), says(4, "am1", usage(30000, 10), [uses("at1", "Bash")])];
  disk.main(main);
  disk.agent("a1", { toolUseId: "t1" }, agent);
  await disk.stop();
  assert.equal(disk.input(), 33000);
  assert.ok(!disk.sent.some((span) => span.toolName === "Bash"), "a tool that is still running waits");
  disk.agent("a1", { toolUseId: "t1", finished: true }, [...agent, returns(5, "at1"), says(6, "am2", usage(40000, 10))]);
  disk.main([...main, asks(7, "p2"), says(8, "m3", usage(100, 10)), notice(9, "n1", "t1"), says(10, "m4", usage(500, 10))]);
  disk.remember();
  await disk.stop();
  await disk.stop();
  assert.equal(disk.input(), 73600);
  const [first, second] = [...new Set(disk.sent.map((span) => span.runId))];
  assert.deepEqual(disk.sent.filter((span) => span.runId === second).map((span) => span.spanType), ["llm_call", "run_end"]);
  assert.equal(disk.sent.find((span) => span.inputTokens === 500).runId, first, "the reply to the notice belongs to the turn that started the work");
  assert.equal(disk.sent.filter((span) => span.spanType === "run_end").length, 2);
});

test("a model call that a forked subagent or a forked session copies is counted once", async () => {
  const disk = sessionOnDisk();
  const starts = says(1, "m1", usage(1000, 10), [uses("t1", "Agent")]);
  const history = [asks(0, "p1"), starts, returns(4, "t1"), says(5, "m2", usage(2000, 10))];
  disk.main(history);
  disk.agent("a1", { toolUseId: "t1", isFork: true }, [starts, returns(2, "t1"), says(3, "am1", usage(30000, 10))]);
  await disk.stop();
  assert.equal(disk.input(), 33000);
  // A forked session copies every line under its own id and names the session that made each call.
  const copy = history.map((line) => ({ ...line, sessionId: "s2", ...(line.type === "assistant" ? { requestSessionId: "s1" } : {}) }));
  disk.main([...copy, { ...asks(20, "p2"), sessionId: "s2" }, { ...says(21, "m3", usage(500, 10)), sessionId: "s2" }], "s2");
  await disk.stop("s2");
  assert.equal(disk.input(), 33500);
  assert.equal(disk.sent.at(-1).sessionId, "s2");
  const fresh = turnSpans(parseTranscript(copy.map((line) => JSON.stringify(line)).join("\n")), parseTranscript(copy.map((line) => JSON.stringify(line)).join("\n")).turns[0], base);
  assert.equal(fresh[0].spanId, disk.sent[0].spanId, "copied history keeps the ids of the session that made it");
});

test("a turn made while tracing was off is never sent, nor are its subagents, also in a forked session", async () => {
  const steps = [
    [asks(0, "p1"), says(1, "m1", usage(1, 1))],
    [asks(10, "p2"), says(11, "m2", usage(10, 1), [uses("t2", "Agent")]), returns(12, "t2", "started"), says(13, "m3", usage(100, 1))],
    [asks(20, "p3"), says(21, "m4", usage(1000, 1))],
  ];
  for (const [switches, tokens] of [[[true, false, true], 1001], [[false, false, true], 1000]]) {
    const disk = sessionOnDisk();
    for (const [i, enabled] of switches.entries()) {
      disk.main(steps.slice(0, i + 1).flat());
      // The background subagent of the second turn ends after that turn.
      if (i === 2) disk.agent("a1", { toolUseId: "t2" }, [asks(12, "ap1"), says(19, "am1", usage(10000, 1))]);
      disk.config.enabled = enabled;
      await disk.stop();
    }
    assert.equal(disk.input(), tokens, String(switches));
    disk.main([...steps.flat(), asks(30, "p4"), says(31, "m5", usage(100000, 1))].map((line) => ({ ...line, sessionId: "s2" })), "s2");
    await disk.stop("s2");
    assert.equal(disk.input(), 100000 + tokens, "the copy in a forked session stays unsent too");
  }
  const noKey = sessionOnDisk();
  noKey.config.apiKey = "";
  noKey.main(steps[0]);
  await noKey.stop();
  assert.equal(existsSync(noKey.config.stateDir), false, "nothing is written for people who never had a key");
});

test("a turn made without a key never shows its text, and one that no hook ran for is not sent", async () => {
  const text = (second, id, tokens, name) => [asks(second, `p${id}`, `PROMPT-${name}`), says(second + 1, `m${id}`, usage(tokens, 1), [{ type: "text", text: `ANSWER-${name}` }])];
  const steps = [text(0, 1, 1, "a"), text(10, 2, 10, "b"), text(20, 3, 100, "c")];
  for (const [middle, tokens] of [[{ apiKey: "", enabled: false }, 101], [{ apiKey: "" }, 111], [undefined, 101]]) {
    const disk = sessionOnDisk();
    const on = { apiKey: "k", enabled: true, content: "full" };
    for (const [i, settings] of [on, middle, on].entries()) {
      disk.main(steps.slice(0, i + 1).flat());
      Object.assign(disk.config, settings);
      if (settings) await disk.stop();
    }
    const sent = JSON.stringify(disk.sent);
    assert.equal(disk.input(), tokens);
    assert.ok(sent.includes("PROMPT-a") && sent.includes("ANSWER-c"));
    assert.doesNotMatch(sent, /(PROMPT|ANSWER)-b/, JSON.stringify(middle));
  }
});

test("subagent files without a details file, and in a nested folder, still count", async () => {
  const disk = sessionOnDisk();
  disk.main([asks(0, "p1"), says(1, "m1", usage(1000, 10)), asks(10, "p2"), says(11, "m2", usage(2000, 10), [uses("t2", "Agent")]), { ...returns(15, "t2"), toolUseResult: { agentId: "a2" } }, says(16, "m3", usage(3000, 10))]);
  disk.agent("a1", undefined, [asks(2, "ap1"), says(3, "am1", usage(10000, 10))], "workflows/w1");
  disk.agent("a2", undefined, [asks(12, "bp1"), says(13, "bm1", usage(20000, 10))]);
  disk.remember();
  await disk.stop();
  assert.equal(disk.input(), 36000);
  const span = (tokens) => disk.sent.find((s) => s.inputTokens === tokens);
  assert.equal(span(10000).runId, span(1000).runId, "without a link, the turn that was open when it started");
  assert.equal(span(20000).parentSpanId, disk.sent.find((s) => s.toolName === "Agent").spanId);
});

test("cache writes kept for an hour are sent apart from the total, and left out when there are none", async () => {
  const disk = sessionOnDisk();
  disk.main([asks(0, "p1"), says(1, "m1", usage(10, 10, 800)), says(2, "m2", usage(10, 10))]);
  await disk.stop();
  assert.equal(disk.sent[0].metadata.cacheWriteTokens, 800);
  assert.deepEqual(disk.sent[0].metadata.usage, { cache_creation: { ephemeral_1h_input_tokens: 800 } });
  assert.equal(disk.sent[1].metadata.usage, undefined);
});

test("a last reply that Claude Code writes after the hook started is waited for, and a turn without it is sent later", async () => {
  const disk = sessionOnDisk();
  const lines = [asks(0, "p1"), says(1, "m1", usage(1000, 10), [uses("t1", "Read")]), returns(2, "t1")];
  const reply = says(3, "m2", usage(2000, 10));
  const stop = (deps) => run({ transcript_path: disk.path, hook_event_name: "Stop", last_assistant_message: "secret answer" }, disk.config, { fetchImpl: async (url, init) => { disk.sent.push(JSON.parse(init.body)); return { ok: true, status: 202 }; }, ...deps });
  disk.main(lines);
  await stop({ writeWaitMs: 60 });
  assert.equal(disk.sent.length, 0, "not sent without its last reply");
  setTimeout(() => disk.main([...lines, reply]), 120);
  await stop();
  assert.equal(disk.input(), 3000);
  disk.main([...lines, reply, asks(10, "p2"), { ...says(11, "m3", usage(4000, 10)), message: { ...says(11, "m3", usage(4000, 10)).message, stop_reason: null } }]);
  await stop({ writeWaitMs: 0 });
  assert.equal(disk.input(), 7000, "older versions write no stop reason, so the text of the reply decides");
});

test("a reply cut off at the output limit is not the last one when Claude Code asks for the rest", async () => {
  const disk = sessionOnDisk();
  const cut = says(1, "m1", usage(1000, 10));
  cut.message.stop_reason = "max_tokens";
  const lines = [asks(0, "p1"), cut, asks(2, "resume", "Output token limit hit. Resume directly", { isMeta: true })];
  disk.main(lines);
  setTimeout(() => disk.main([...lines, says(3, "m2", usage(2000, 10))]), 120);
  await disk.stop("s1", { last_assistant_message: "secret answer" });
  assert.equal(disk.input(), 3000);
});

test("the hook does not wait for work that starts only after it, and that work is still sent later", async () => {
  const timed = async (disk, input) => {
    const start = Date.now();
    await disk.stop("s1", input);
    return Date.now() - start;
  };
  const named = { last_assistant_message: "secret answer" };
  for (const [next, input] of [[asks(2, "feedback", "Stop hook feedback: go on", { isMeta: true }), named], [notice(2, "n1", "t0"), named], [asks(2, "feedback", "Stop hook feedback: go on", { isMeta: true }), {}]]) {
    const disk = sessionOnDisk();
    const lines = [asks(0, "p1"), says(1, "m1", usage(1000, 10)), next];
    disk.main(lines);
    assert.ok((await timed(disk, input)) < 1000);
    assert.equal(disk.input(), 1000);
    setTimeout(() => disk.main([...lines, says(3, "m2", usage(2000, 10))]), 120);
    await disk.stop("s1", input);
    assert.equal(disk.input(), 3000, "its own hook waits for its reply");
  }
  const older = sessionOnDisk();
  older.config.content = "full";
  const lines = [asks(0, "p1"), says(1, "m1", usage(1000, 10)), notice(2, "n1", "t0")];
  older.main(lines);
  setTimeout(() => older.main([...lines, says(3, "m2", usage(2000, 10), [{ type: "text", text: "later" }])]), 120);
  await older.stop("s1", { last_assistant_message: "later" });
  assert.equal(older.input(), 0, "a turn no hook ran for is not sent, nor is work that follows from it");
  const tool = sessionOnDisk();
  tool.main([asks(0, "p1"), says(1, "m1", usage(1000, 10), [uses("t1", "StructuredOutput")]), returns(2, "t1")]);
  assert.ok((await timed(tool, {})) < 1000, "a run that ends on a tool names no reply");
  assert.equal(tool.input(), 1000);
});

test("each time Claude is sent back, the hook that runs for that reply decides whether it is sent", async () => {
  const disk = sessionOnDisk();
  disk.config.content = "full";
  const back = (second, uuid) => asks(second, uuid, "Stop hook feedback: go on", { isMeta: true });
  const reply = (second, id, tokens, text) => says(second, id, usage(tokens, 10), [{ type: "text", text }]);
  const lines = [asks(0, "p1"), reply(1, "m1", 1000, "one"), back(2, "f1"), reply(3, "m2", 2000, "made while off"), back(4, "f2"), reply(5, "m3", 4000, "three")];
  const start = Date.now();
  disk.main(lines.slice(0, 3));
  await disk.stop("s1", { last_assistant_message: "one" });
  disk.config.enabled = false;
  disk.main(lines.slice(0, 5));
  await disk.stop("s1", { last_assistant_message: "made while off" });
  disk.config.enabled = true;
  disk.main(lines);
  await disk.stop("s1", { last_assistant_message: "three" });
  assert.equal(disk.input(), 5000);
  assert.ok(!JSON.stringify(disk.sent).includes("made while off"));
  assert.ok(Date.now() - start < 1000, "nothing to wait for");
});

test("a call made in fast mode is marked, next to its cache writes, and other calls are not", async () => {
  const disk = sessionOnDisk();
  disk.main([asks(0, "p1"), says(1, "m1", { ...usage(10, 10, 800), speed: "fast" }), says(2, "m2", { ...usage(20, 10), speed: "fast" }), says(3, "m3", { ...usage(30, 10), speed: "standard" })]);
  await disk.stop();
  assert.deepEqual(disk.sent.slice(0, 3).map((span) => span.metadata.usage), [{ cache_creation: { ephemeral_1h_input_tokens: 800 }, speed: "fast" }, { speed: "fast" }, undefined]);
});

// The three lines Claude Code 2.1.356 writes for one summary: what was sent, the request, and the usage that came back.
const summary = (second, id, tokens, { agentId, came = {} } = {}) => {
  const line = (part, parent, extra) => ({ parentUuid: parent && `${id}-${parent}`, uuid: `${id}-${part}`, agentId: "model-calls", isSidechain: true, sessionId: "s1", timestamp: at(second), ...extra });
  return [
    line("sent", null, { type: "attachment", attachment: { type: "model_call", source: "compact", sent: { model: "claude-opus-5-5", from: { runs: [{ ...(agentId ? { agentId } : {}), count: 9 }, { agentId: "model-calls", count: 1 }] } } } }),
    line("request", "sent", { type: "user", isMeta: true, message: { role: "user", content: "secret instructions" } }),
    line("came", "request", { type: "attachment", timestamp: at(second + 2), attachment: { type: "model_call", source: "compact", came: { isAborted: false, isAnswered: true, stop_reason: "end_turn", usage: tokens, ...came } } }),
  ];
};

test("background work is sent with the strictest setting between its start and its notice", async () => {
  // The settings while the work starts, for a turn typed meanwhile, and for the notice that the work has ended.
  for (const [starts, meanwhile, ends, shown] of [["full", "full", "full", "all"], ["off", "full", "full", "none"], ["redacted", "full", "full", "hidden"], [undefined, "full", "full", "none"], ["full", "off", "full", "none"], ["full", "redacted", "full", "hidden"], ["full", "full", "off", "none"]]) {
    const disk = sessionOnDisk();
    const use = (content) => Object.assign(disk.config, { enabled: content !== "off", content: content === "off" ? "full" : content });
    const lines = [asks(0, "p1", "Go"), says(1, "m1", usage(1, 1), [uses("t1", "Agent", {})]), returns(2, "t1", "started"), says(3, "m2", usage(10, 1), [{ type: "text", text: "Started" }])];
    disk.main(lines);
    if (starts) await (use(starts), disk.stop());
    lines.push(asks(10, "p2", "Else"), says(11, "m3", usage(100, 1), [{ type: "text", text: "Ok" }]));
    disk.main(lines);
    await (use(meanwhile), disk.stop());
    disk.agent("a1", { toolUseId: "t1", finished: true }, [asks(2, "ap1", "Look"), says(15, "am1", usage(1000, 1), [{ type: "text", text: "RESULT" }])]);
    lines.push(asks(20, "n1", "<task-notification>\n<tool-use-id>t1</tool-use-id>\n<result>RESULT</result>", { origin: { kind: "task-notification" } }), says(21, "m4", usage(10000, 1), [{ type: "text", text: "RESULT" }]));
    disk.main(lines);
    await (use(ends), disk.stop());
    lines.push(asks(30, "p3", "Last"), says(31, "m5", usage(100000, 1), [{ type: "text", text: "Ok" }]));
    disk.main(lines);
    await (use("full"), disk.stop());
    const name = `${starts} ${meanwhile} ${ends}`;
    assert.equal(Math.floor(disk.input() / 1000) % 100, shown === "none" ? 0 : 11, name);
    assert.equal(JSON.stringify(disk.sent).includes("RESULT"), shown === "all", name);
  }
});

test("a notice without the tool call that started the work is matched by its subagent, or else its text stays hidden", async () => {
  // Claude Code leaves the tool call out when a subagent went on after work of its own. The task id is then the subagent's.
  const byTask = "<task-id>a1</task-id>\n";
  for (const [starts, link, shown] of [["full", byTask, "all"], ["redacted", byTask, "hidden"], ["off", byTask, "none"], ["full", "", "hidden"], ["redacted", "", "hidden"], ["off", "", "none"], ["redacted", "<tool-use-id>elsewhere</tool-use-id>\n", "hidden"]]) {
    const disk = sessionOnDisk();
    const use = (content) => Object.assign(disk.config, { enabled: content !== "off", content: content === "off" ? "full" : content });
    const lines = [asks(0, "p1", "Go"), says(1, "m1", usage(1, 1), [uses("t1", "Agent", {})]), { ...returns(2, "t1", "started"), toolUseResult: { agentId: "a1" } }, says(3, "m2", usage(10, 1), [{ type: "text", text: "Started" }])];
    disk.main(lines);
    await (use(starts), disk.stop());
    lines.push(asks(10, "p2", "Else"), says(11, "m3", usage(100, 1), [{ type: "text", text: "Ok" }]));
    disk.main(lines);
    await (use("full"), disk.stop());
    lines.push(asks(20, "n1", `<task-notification>\n${link}<result>RESULT</result>`, { origin: { kind: "task-notification" } }), says(21, "m4", usage(10000, 1), [{ type: "text", text: "RESULT" }]));
    disk.main(lines);
    await disk.stop();
    const name = `${starts} ${link}`;
    assert.equal(disk.input() >= 10000, shown !== "none", name);
    assert.equal(JSON.stringify(disk.sent).includes("RESULT"), shown === "all", name);
    if (starts === "full" && link === byTask) assert.equal(disk.sent.find((span) => span.inputTokens === 10000).runId, disk.sent.find((span) => span.inputTokens === 1).runId, "it belongs to the run that started it");
  }
});

test("a notice's own words name no tool call, unknown turns count as off, and a reply that goes on after it shows no more", async () => {
  const byTask = "<task-id>a1</task-id>\n";
  const other = "<task-id>zz</task-id>\n";
  const full = "<tool-use-id>t2</tool-use-id> ";
  // The settings while the work starts and for a turn typed meanwhile, how the notice names the work, and what its result starts with.
  for (const [starts, meanwhile, link, words, shown] of [["redacted", "full", byTask, full, "hidden"], ["redacted", "full", other, "", "hidden"], ["redacted", "full", byTask, "", "hidden"], ["full", "off", byTask, "", "none"], [undefined, "full", other, "", "none"], ["full", "full", byTask, full, "all"]]) {
    const disk = sessionOnDisk();
    const use = (content) => Object.assign(disk.config, { enabled: content !== "off", content: content === "off" ? "full" : content });
    const lines = [asks(0, "p1", "Go"), says(1, "m1", usage(1, 1), [uses("t1", "Agent", {})]), { ...returns(2, "t1", "started"), toolUseResult: { agentId: "a1" } }, says(3, "m2", usage(10, 1), [{ type: "text", text: "Started" }])];
    disk.main(lines);
    if (starts) await (use(starts), disk.stop());
    lines.push(asks(10, "p2", "Else"), says(11, "m3", usage(100, 1), [uses("t2", "Agent", {})]), returns(12, "t2", "started"), says(13, "m4", usage(100, 1), [{ type: "text", text: "Ok" }]));
    disk.main(lines);
    await (use(meanwhile), disk.stop());
    lines.push(asks(20, "n1", `<task-notification>\n${link}<summary>Done</summary>\n<result>${words}RESULT</result>`, { origin: { kind: "task-notification" } }), says(21, "m5", usage(10000, 1), [{ type: "text", text: "RESULT" }]));
    disk.main(lines);
    await (use("full"), disk.stop());
    lines.push(asks(22, "back", "Stop hook feedback: go on", { isMeta: true }), says(23, "m6", usage(10000, 1), [{ type: "text", text: "RESULT again" }]));
    disk.main(lines);
    await disk.stop();
    const name = `${starts} ${meanwhile} ${link}${words}`;
    assert.equal(Math.floor(disk.input() / 10000), shown === "none" ? 0 : 2, name);
    assert.equal(JSON.stringify(disk.sent).includes("RESULT"), shown === "all", name);
  }
});

test("work Claude was sent back to and that was interrupted follows the setting of the prompt it belongs to", async () => {
  for (const [enabled, tokens] of [[true, 1111], [false, 1000]]) {
    const disk = sessionOnDisk();
    const same = { promptId: "typed-1" };
    const lines = [asks(0, "p1", "Go", same), says(1, "m1", usage(1, 1)), asks(2, "f1", "Stop hook feedback: go on", { isMeta: true, ...same }), says(3, "m2", usage(10, 1)), asks(4, "x1", [{ type: "text", text: "[Request interrupted by user]" }], same), asks(5, "p2", "Next", { promptId: "typed-2" }), says(6, "m3", usage(100, 1)), asks(7, "p3", "Last", { promptId: "typed-3" }), says(8, "m4", usage(1000, 1))];
    disk.main(lines);
    disk.config.enabled = enabled;
    for (const prompt_id of ["typed-1", "typed-2"]) await disk.stop("s1", { hook_event_name: "UserPromptSubmit", prompt_id });
    assert.equal(disk.sent.length, 0);
    disk.config.enabled = true;
    await disk.stop();
    assert.equal(disk.input(), tokens);
  }
});

test("the calls that summarize a conversation are counted once, in the open turn or under the subagent, and never with their text", async () => {
  const disk = sessionOnDisk();
  disk.config.content = "full";
  disk.main([asks(0, "p1", "Go"), says(1, "m1", usage(1000, 10), [uses("t1", "Agent", {})]), { ...returns(9, "t1", "ok"), toolUseResult: { agentId: "a1" } }, says(12, "m2", usage(2000, 10), [{ type: "text", text: "Done" }]), asks(20, "p2", "/compact"), asks(30, "p3", "Next"), says(31, "m3", usage(3000, 10), [{ type: "text", text: "Done" }])]);
  disk.agent("a1", { toolUseId: "t1" }, [asks(2, "ap1", "Look"), says(3, "am1", usage(4000, 10), [{ type: "text", text: "Ok" }])]);
  disk.summaries([
    ...summary(5, "c1", { ...usage(10000, 500, 300), speed: "fast" }, { agentId: "a1" }),
    ...summary(10, "c2", usage(20000, 600)),
    ...summary(21, "c3", usage(40000, 700)),
    ...summary(25, "c4", undefined, { came: { isAborted: true, usage: null } }),
  ]);
  disk.remember();
  await disk.stop();
  const span = (tokens) => disk.sent.find((s) => s.inputTokens === tokens);
  assert.equal(disk.input(), 10000 + 300 + 70000);
  assert.equal(span(10300).parentSpanId, disk.sent.find((s) => s.toolName === "Agent").spanId);
  assert.equal(span(10300).metadata.subagent, true);
  assert.deepEqual(span(10300).metadata.usage, { cache_creation: { ephemeral_1h_input_tokens: 300 }, speed: "fast" });
  assert.equal(span(20000).runId, span(1000).runId, "one that ran by itself belongs to the turn it interrupted");
  assert.equal(span(20000).metadata.subagent, undefined);
  assert.deepEqual([span(20000).modelId, span(20000).outputTokens, span(20000).latencyMs, span(20000).metadata.purpose], ["claude-opus-5-5", 600, 2000, "compact"]);
  assert.equal(span(40000).runId, disk.sent.find((s) => s.spanType === "run_end" && s.createdAt === at(20)).runId);
  assert.ok(!JSON.stringify(disk.sent).includes("secret"));
  await disk.stop();
  assert.equal(disk.input(), 80300, "a second stop sends nothing again");
});

test("work after a stop hook sends Claude back is counted in the same run", async () => {
  const disk = sessionOnDisk();
  const main = [asks(0, "p1"), says(1, "m1", usage(1000, 10))];
  disk.main(main);
  await disk.stop();
  disk.main([...main, asks(2, "h1", "Stop hook feedback: secret", { isMeta: true }), says(3, "m2", usage(2000, 10), [uses("t1", "Bash")]), returns(4, "t1"), asks(4.5, "x1", "a reminder", { isMeta: true }), says(5, "m3", usage(3000, 10))]);
  await disk.stop();
  await disk.stop();
  assert.equal(disk.input(), 6000);
  assert.equal(new Set(disk.sent.map((span) => span.runId)).size, 1);
  assert.equal(disk.sent.filter((span) => span.spanType === "run_end").length, 1);
  assert.ok(!JSON.stringify(disk.sent).includes("secret"));
});

test("a failed subagent call sends no agent names or API error text", async () => {
  for (const name of ["Agent", "Task"]) {
    const disk = sessionOnDisk();
    const error = { is_error: true };
    disk.main([asks(0, "p1"), says(1, "m1", usage(10, 10), [uses("t1", name), uses("t2", name)]), returns(2, "t1", "Agent type 'secret-x' not found. Available agents: secret-y", error), returns(3, "t2", "API Error: 400 secret detail", error), says(4, "m2", usage(10, 10))]);
    await disk.stop();
    assert.deepEqual(disk.sent.filter((span) => span.errorType).map((span) => span.errorMessage), [`${name} returned an error`, `${name} returned an error`]);
    assert.ok(!JSON.stringify(disk.sent).includes("secret"));
  }
});

test("a subagent killed while its tool ran still has its last model call counted, and an API error note is not a call", async () => {
  const disk = sessionOnDisk();
  const main = [asks(0, "p1"), says(1, "m1", usage(1000, 10), [uses("t1", "Agent")])];
  const agent = [asks(2, "ap1"), says(3, "am1", usage(30000, 10), [uses("at1", "Bash")])];
  const note = says(3.5, "note", usage(0, 0));
  note.message.model = "<synthetic>";
  disk.main([...main, asks(10, "p2"), says(11, "m2", usage(100, 10))]);
  disk.agent("a1", { toolUseId: "t1" }, agent);
  disk.agent("a2", { toolUseId: "t1" }, [asks(2, "bp1"), note]);
  disk.remember();
  await disk.stop();
  assert.equal(disk.input(), 31100);
  assert.ok(!disk.sent.some((span) => span.toolName === "Bash" || span.modelId === "<synthetic>"));
  disk.agent("a1", { toolUseId: "t1" }, [...agent, returns(12, "at1")]);
  await disk.stop();
  assert.equal(disk.sent.filter((span) => span.toolName === "Bash").length, 1, "its tool follows once it returns");
  assert.equal(disk.input(), 31100);
});

test("when Uncoil is down the queue stops early and waits a minute, and one bad span does not hold up the rest", async () => {
  const lines = [asks(0, "p1"), ...Array.from({ length: 40 }, (_, i) => says(i + 1, `m${i}`, usage(1, 1)))];
  const attempt = async (answer) => {
    const disk = sessionOnDisk();
    disk.main(lines);
    let clock = 1_000_000;
    const spans = [];
    const stop = () => run({ transcript_path: disk.path, hook_event_name: "Stop" }, disk.config, { now: () => clock, fetchImpl: async (url, init) => { spans.push(JSON.parse(init.body).spanId); return answer(spans); } });
    await stop();
    return { spans, stop, wait: (ms) => (clock += ms) };
  };
  for (const answer of [() => { throw new TypeError("fetch failed"); }, () => ({ ok: false, status: 503 })]) {
    const down = await attempt(answer);
    assert.equal(new Set(down.spans).size, 4);
    assert.equal(down.spans.length, 12);
    await down.stop();
    assert.equal(down.spans.length, 12, "the next turn does not wait again");
    down.wait(61_000);
    await down.stop();
    assert.equal(down.spans.length, 24);
  }
  const hangs = await attempt(() => { throw new DOMException("too slow", "TimeoutError"); });
  assert.equal(hangs.spans.length, 4, "a server that does not answer is not retried");
  let bad;
  const oneBad = await attempt((spans) => ((bad ??= spans[0]), spans.at(-1) === bad ? { ok: false, status: 503 } : { ok: true, status: 202 }));
  assert.equal(new Set(oneBad.spans).size, 41);

  const stored = new Set();
  const badOnes = new Set();
  const fourBad = await attempt((spans) => {
    const spanId = spans.at(-1);
    if (badOnes.size < 4) badOnes.add(spanId);
    if (badOnes.has(spanId)) return { ok: false, status: 500 };
    stored.add(spanId);
    return { ok: true, status: 202 };
  });
  assert.equal(stored.size, 0);
  fourBad.wait(61_000);
  await fourBad.stop();
  assert.equal(stored.size, 37, "four spans that always fail do not hold up the rest");
});

test("a turn is only sent when it was made with tracing on, and never with more text than it was made with", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  const transcript = join(dir, "session.jsonl");
  const at = (second) => new Date(Date.UTC(2026, 11, 24, 7, 0, second)).toISOString();
  const say = (name, second, file = transcript, turnPromptId = `p-${name}`, promptId = `p-${name}`) =>
    [
      { type: "user", promptId, turnPromptId, uuid: `u-${name}`, sessionId: "s", timestamp: at(second), message: { role: "user", content: `prompt-${name}` } },
      { type: "assistant", uuid: `a-${name}`, sessionId: "s", timestamp: at(second + 1), message: { id: `m-${name}`, model: `model-${name}`, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "ok" }] } },
    ].forEach((line) => appendFileSync(file, `${JSON.stringify(line)}\n`));
  const bodies = [];
  let status = 200;
  const fetchImpl = async (_url, init) => {
    if (status === 200) bodies.push(init.body);
    return { ok: status === 200, status };
  };
  const hook = (settings, input) => run({ transcript_path: transcript, ...input }, { ...base, stateDir: join(dir, "state"), ...settings }, { fetchImpl });
  const start = (settings, name) => hook(settings, { hook_event_name: "UserPromptSubmit", prompt_id: `p-${name}` });
  const stop = (settings) => hook(settings, { hook_event_name: "Stop" });

  say("off", 1);
  await stop({ enabled: false });
  say("unknown", 3); // made before the plugin was updated
  // No Stop hook runs for a turn that fails or is interrupted.
  await start({}, "failed");
  say("failed", 5);
  appendFileSync(transcript, `${JSON.stringify({ type: "user", promptId: "p-failed", uuid: "u-mark", timestamp: at(7), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } })}\n`);
  await start({ enabled: false }, "failedoff");
  say("failedoff", 8);
  say("on", 10);
  await stop({});
  status = 400;
  say("hidden", 15);
  await stop({ content: "redacted" });
  status = 200;
  say("last", 20);
  await stop({});

  const sent = bodies.join("\n");
  assert.ok(!/(prompt|model)-off/.test(sent), "nothing of the turn made while tracing was off");
  assert.ok(!/(prompt|model)-unknown/.test(sent), "nothing of a turn whose setting is unknown");
  assert.ok(!/(prompt|model)-failedoff/.test(sent), "nothing of a turn that failed while tracing was off");
  assert.ok(sent.includes("prompt-failed") && !sent.includes("[Request interrupted"), "a turn that failed or was interrupted while tracing was on, as one turn");
  assert.ok(sent.includes("prompt-on") && sent.includes("prompt-last"));
  assert.ok(sent.includes("model-hidden") && !sent.includes("prompt-hidden"), "a turn made with hidden text stays hidden");

  // A fork copies the older turns to a new file. Versions differ in whether they keep the ids of the older prompts.
  for (const kept of ["p-off", null]) {
    bodies.length = 0;
    const fork = join(dir, `fork-${kept}.jsonl`);
    say("off", 1, fork, kept, "p-new");
    await hook({}, { transcript_path: fork, hook_event_name: "UserPromptSubmit", prompt_id: "p-new" });
    say("new", 30, fork, kept && "p-new", "p-new");
    await hook({}, { transcript_path: fork, hook_event_name: "Stop", prompt_id: "p-new" });
    assert.ok(bodies.join("").includes("prompt-new") && !bodies.join("").includes("-off"), "a fork sends only its own turn");
  }
});
