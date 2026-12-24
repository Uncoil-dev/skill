import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

const stateFor = (dir, transcript) => join(dir, `${id(transcript)}.json`);
/** The fixture holds several turns, as if a Stop hook had run after each of them with full text on. */
function rememberFixture(dir) {
  for (const turn of parseTranscript(readFileSync(fixture, "utf8")).turns) rememberContent(`${stateFor(dir, fixture)}.content`, turn.id, "full");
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
  rememberFixture(dir);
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
  rememberFixture(dir);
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
  rememberFixture(dir);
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
  assert.equal(sent.length, 6);
  assert.equal(new Set(sent).size, 6, "no span is sent twice");
});

test("reads the turn list that older versions saved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  rememberFixture(dir);
  let count = 0;
  const fetchImpl = async () => { count++; return { ok: true, status: 202 }; };
  const config = { ...base, stateDir: dir };
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  const [file] = (await import("node:fs")).readdirSync(dir);
  const saved = JSON.parse(readFileSync(join(dir, file), "utf8"));
  writeFileSync(join(dir, file), JSON.stringify(saved.turns));
  await run({ transcript_path: fixture, hook_event_name: "Stop" }, config, { fetchImpl });
  assert.equal(count, 6);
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
