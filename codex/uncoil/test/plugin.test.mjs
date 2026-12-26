import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { parseTranscript } from "../src/parse.mjs";
import { scrub, shown, turnSpans } from "../src/send.mjs";
import { contentOf, madeWith, rememberContent } from "../src/content.mjs";
import { run, stateFile } from "../src/hook.mjs";
import { sendAfterTurn, waitForEnd } from "../src/background.mjs";

const fixture = join(import.meta.dirname, "fixtures", "basic.jsonl");
const base = { apiKey: "uncoil_sk_live_x", host: "https://eu.cloud.uncoil.dev", enabled: true, tags: [], content: "full", maxChars: 100, debug: false };

/** Most tests are about sending, so they act as if the hook of every turn ran with this content setting. */
const remember = (path, { stateDir, content }) => {
  for (const turn of parseTranscript(readFileSync(path, "utf8")).turns) rememberContent(`${stateFile({ stateDir }, path)}.content`, turn.id, content);
};
const runKnown = (input, config, deps) => {
  remember(input.transcript_path, config);
  return run(input, config, deps);
};
const sendKnown = (job, load, options) => {
  remember(job.transcript_path, load());
  return sendAfterTurn(job, load, options);
};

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
  await runKnown({ transcript_path: fixture }, config, { fetchImpl });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, "https://eu.cloud.uncoil.dev/api/ingest");
  assert.equal(calls[0].auth, "Bearer uncoil_sk_live_x");
  await runKnown({ transcript_path: fixture }, config, { fetchImpl });
  assert.equal(calls.length, 3);
});

// A real session from Codex 0.179: one turn of scripted tool calls, then a steered one, a shell command typed by the person, an interrupted turn and a compaction.
const newest = parseTranscript(readFileSync(join(import.meta.dirname, "fixtures", "codex-0.179.jsonl"), "utf8"));

test("reads what the person asked from the newest session files, without attachments", () => {
  assert.deepEqual(newest.turns.map((turn) => turn.prompt), ["QUESTIONTEXT", "FIRSTQ", "", "HANGQ", ""]);
  assert.deepEqual(newest.turns.map((turn) => turn.done), [true, true, true, true, true], "a turn the person interrupted is over too");
  assert.equal(turnSpans(newest, newest.turns[0], { ...base, content: "redacted" })[0].input, "[hidden: 12 characters]");
});

test("marks the script whose command, file change or MCP call failed, also when it ended in a later turn", () => {
  assert.deepEqual(newest.turns[0].tools.map((tool) => tool.error), ["exit code 3", undefined, "exit code 1", undefined, "script failed", "failed", undefined, "script failed", "script failed"]);
  assert.deepEqual(newest.turns[1].tools.map((tool) => tool.error), ["exit code 4", undefined]);
  assert.deepEqual(newest.turns[2].tools, [], "a command the person typed is not a step of the agent");
  assert.deepEqual(newest.turns[3].tools.map((tool) => tool.error), ["exit code -1"], "only its own command, not the one left over from an earlier turn");
  assert.ok(newest.turns[0].tools[0].endedAt > newest.turns[0].tools[0].startedAt);
});

test("hidden text stays hidden for the newest session files", () => {
  const sent = JSON.stringify(newest.turns.flatMap((turn) => turnSpans(newest, turn, { ...base, content: "redacted" })));
  for (const text of ["QUESTIONTEXT", "FIRSTQ", "STEERQ", "HANGQ", "all finished", "CMDTEXT", "OUTTEXT", "PATHNAME", "FILENAME", "SECRETORDER", "JSBOOM", "USERSHELL", "PICNAME", "MENTION", "/home/dev", "sleep", "exec_command"]) assert.ok(!sent.includes(text), text);
  assert.ok(sent.includes("exit code 3"));
});

test("lines after a turn's end do not change it, so a step sent again keeps its start time", () => {
  const lines = readFileSync(fixture, "utf8").split("\n").slice(0, 11);
  const late = JSON.stringify({ timestamp: "2026-06-03T12:00:00.000Z", type: "event_msg", payload: { type: "thread_settings_applied" } });
  const ended = (text) => parseTranscript(text).turns[0].endedAt;
  assert.equal(ended([...lines, late].join("\n")), ended(lines.join("\n")));
});

test("reads exit codes from versions that log no result event, and never from the command's own output", () => {
  const line = (type, payload) => JSON.stringify({ timestamp: "2026-06-03T10:00:00.000Z", type, payload });
  const call = (id, name, input, output) => [line("response_item", { type: "function_call", name, call_id: id, arguments: JSON.stringify(input) }), line("response_item", { type: "function_call_output", call_id: id, output })];
  const { turns } = parseTranscript([
    line("event_msg", { type: "task_started", turn_id: "t" }),
    ...call("a", "exec_command", {}, "Chunk ID: 1a\nWall time: 0.1 seconds\nProcess exited with code 3\nOriginal token count: 2\nOutput:\nx"),
    ...call("b", "exec_command", {}, "Chunk ID: 1b\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nProcess exited with code 7\n"),
    ...call("c", "exec_command", {}, "Chunk ID: 1c\nWall time: 0.3 seconds\nProcess running with session ID 42\nOutput:\n"),
    ...call("d", "write_stdin", { session_id: 42 }, "Chunk ID: 1d\nWall time: 2.5 seconds\nProcess exited with code 5\nOutput:\n"),
    ...call("e", "shell_command", {}, "Exit code: 2\nWall time: 0 seconds\nOutput:\n"),
    ...call("f", "find_order", {}, "x"),
    line("event_msg", { type: "mcp_tool_call_end", call_id: "f", result: { Ok: { isError: true } } }),
  ].join("\n"));
  assert.deepEqual(turns[0].tools.map((tool) => tool.error), ["exit code 3", undefined, "exit code 5", undefined, "exit code 2", "failed"], "a failure belongs to the step that started the command");
});

test("marks a patch that does not apply and a tool that does not exist, without the file path", () => {
  const line = (type, payload) => JSON.stringify({ timestamp: "2026-06-03T10:00:00.000Z", type, payload });
  const call = (id, name, output) => [line("response_item", { type: "custom_tool_call", name, call_id: id, input: "x" }), line("response_item", { type: "custom_tool_call_output", call_id: id, output })];
  const refused = "apply_patch verification failed: Failed to read file to update /home/dev/SECRETPATH.txt: No such file or directory (os error 2)";
  const session = parseTranscript([
    line("session_meta", { id: "s" }),
    line("event_msg", { type: "task_started", turn_id: "t" }),
    ...call("a", "apply_patch", refused),
    ...call("b", "find_order", refused),
    ...call("c", "nosuch", "unsupported custom tool call: nosuch"),
    ...call("d", "apply_patch", "Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess."),
  ].join("\n"));
  assert.deepEqual(session.turns[0].tools.map((tool) => tool.error), ["failed", undefined, "failed", undefined]);
  assert.ok(!JSON.stringify(turnSpans(session, session.turns[0], { ...base, content: "redacted" })).includes("SECRETPATH"));
});

test("a turn that names no model, such as compacting in older versions, keeps the one before it, so it gets a price", () => {
  const line = (type, payload) => JSON.stringify({ timestamp: "2026-06-03T10:00:00.000Z", type, payload });
  const start = (id) => line("event_msg", { type: "task_started", turn_id: id });
  const { turns } = parseTranscript([start("a"), line("turn_context", { model: "gpt-5.6-sol" }), start("b"), start("c"), line("turn_context", { model: "gpt-5.4" })].join("\n"));
  assert.deepEqual(turns.map((turn) => turn.model), ["gpt-5.6-sol", "gpt-5.6-sol", "gpt-5.4"]);
});

test("the answer is the last message of the turn", () => {
  const line = (type, payload) => JSON.stringify({ timestamp: "2026-06-03T10:00:00.000Z", type, payload });
  const says = (text) => line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const { turns } = parseTranscript([line("event_msg", { type: "task_started", turn_id: "t" }), says("Looking now."), says("Fixed."), line("event_msg", { type: "task_complete", turn_id: "t", last_agent_message: "Fixed." })].join("\n"));
  assert.equal(turns[0].answer, "Fixed.");
});

test("a rejected turn is retried on the next run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
  let status = 400;
  let count = 0;
  const fetchImpl = async () => ({ ok: status === 200, status, count: count++ });
  const config = { ...base, stateDir: dir };
  await runKnown({ transcript_path: fixture }, config, { fetchImpl });
  status = 200;
  const before = count;
  await runKnown({ transcript_path: fixture }, config, { fetchImpl });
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
  await runKnown({ transcript_path: fixture }, config, deps);
  assert.equal(sent.length, 1);
  refuse = false;
  await runKnown({ transcript_path: fixture }, config, deps);
  assert.equal(sent.length, 1, "nothing is sent while Uncoil asked to wait");
  clock += 30_000;
  await runKnown({ transcript_path: fixture }, config, deps);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 3, "no span is sent twice");
});

test("when Uncoil is down the queue stops early and waits a minute, then every step goes out once", async () => {
  const line = (second, type, payload) => JSON.stringify({ timestamp: new Date(1.79e12 + second * 1000).toISOString(), type, payload });
  const call = (id) => line(2, "response_item", { type: "function_call", name: "exec_command", call_id: id, arguments: "{}" });
  const turn = (id, tools) => [line(1, "event_msg", { type: "task_started", turn_id: id }), ...Array.from({ length: tools }, (_, i) => call(`${id}-${i}`)), line(3, "event_msg", { type: "task_complete", turn_id: id })];
  const attempt = async (answer) => {
    const dir = mkdtempSync(join(tmpdir(), "uncoil-"));
    const path = join(dir, "s.jsonl");
    writeFileSync(path, [line(0, "session_meta", { id: "s" }), ...turn("t1", 10), ...turn("t2", 27)].join("\n"));
    let clock = 1_000_000;
    const tried = [];
    const stored = [];
    const state = { answer };
    const stop = () => runKnown({ transcript_path: path }, { ...base, stateDir: dir }, { now: () => clock, fetchImpl: async (url, init) => {
      const { spanId, createdAt } = JSON.parse(init.body);
      tried.push(spanId);
      const reply = state.answer(spanId);
      if (reply.ok) stored.push(`${spanId} ${createdAt}`);
      return reply;
    } });
    await stop();
    return { tried, stored, state, stop, wait: (ms) => (clock += ms) };
  };
  const ok = () => ({ ok: true, status: 202 });
  const failing = (status) => ({ ok: false, status });
  for (const answer of [() => { throw new TypeError("fetch failed"); }, () => failing(503)]) {
    const down = await attempt(answer);
    assert.equal(new Set(down.tried).size, 4);
    assert.equal(down.tried.length, 12);
    down.state.answer = ok;
    await down.stop();
    assert.equal(down.tried.length, 12, "the next turn does not wait again");
    down.wait(61_000);
    await down.stop();
    assert.equal(down.stored.length, 41);
    assert.equal(new Set(down.stored).size, 41, "nothing is lost and nothing is sent twice");
    await down.stop();
    assert.equal(down.stored.length, 41);
  }
  const hangs = await attempt(() => { throw new DOMException("too slow", "TimeoutError"); });
  assert.equal(hangs.tried.length, 4, "a server that does not answer is not retried");

  const bad = new Set();
  const fourBad = await attempt((spanId) => {
    if (bad.size < 4) bad.add(spanId);
    return bad.has(spanId) ? failing(500) : ok();
  });
  assert.equal(fourBad.stored.length, 0);
  fourBad.wait(61_000);
  await fourBad.stop();
  assert.equal(fourBad.stored.length, 37, "four steps that always fail do not hold up the rest");
});

const event = (type, payload) => `${JSON.stringify({ timestamp: "2026-06-03T10:00:00.000Z", type: "event_msg", payload: { type, ...payload } })}\n`;
const reading = (input, total) => event("token_count", { info: { last_token_usage: { input_tokens: input }, total_token_usage: { total_tokens: total } } });
const until = async (done) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
};

test("the hook returns at once and the turn goes out once, after Codex ended it, with the tokens another hook added", async () => {
  const sent = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk)).on("end", () => {
      sent.push(JSON.parse(body));
      response.writeHead(202).end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const path = join(home, "s.jsonl");
    writeFileSync(path, `${JSON.stringify({ type: "session_meta", payload: { id: "s" } })}\n${event("task_started", { turn_id: "t" })}${reading(100, 100)}`);
    const env = { ...process.env, HOME: home, USERPROFILE: home, UNCOIL_API_KEY: "k", UNCOIL_HOST: `http://127.0.0.1:${server.address().port}`, UNCOIL_CODEX_CONTENT: "redacted" };
    const hook = () => new Promise((resolve) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, "..", "src", "hook.mjs")], { env, stdio: ["pipe", "ignore", "ignore"] });
      child.on("exit", resolve);
      child.stdin.end(JSON.stringify({ transcript_path: path, turn_id: "t", cwd: home, hook_event_name: "Stop", last_assistant_message: "ANSWERTEXT" }));
    });
    await hook();
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(sent.length, 0, "nothing is sent while the turn can still go on");
    appendFileSync(path, reading(50, 150));
    await Promise.all([hook(), hook()]);
    appendFileSync(path, event("task_complete", { turn_id: "t", last_agent_message: "ANSWERTEXT" }));
    await until(() => sent.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(sent.map((span) => span.spanType).sort(), ["llm_call", "run_end"], "three hooks for one turn send it once");
    assert.equal(sent.find((span) => span.spanType === "llm_call").inputTokens, 150);
    assert.ok(!JSON.stringify(sent).includes("ANSWERTEXT"));
  } finally {
    server.close();
  }
});

test("the last turn is tried again after a rate limit, and not after Uncoil refused it", async () => {
  const attempt = async (refusal) => {
    const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
    const path = join(stateDir, "s.jsonl");
    writeFileSync(path, event("task_started", { turn_id: "t" }) + event("task_complete", { turn_id: "t" }));
    let count = 0;
    const stored = [];
    const fetchImpl = async (url, init) => {
      if (count++ === 0) return refusal;
      stored.push(JSON.parse(init.body).spanId);
      return { ok: true, status: 202 };
    };
    await sendKnown({ transcript_path: path, turn_id: "t" }, () => ({ ...base, stateDir }), { fetchImpl });
    return { count, stored };
  };
  const limited = await attempt({ ok: false, status: 429, headers: new Headers({ "retry-after": "1" }) });
  assert.equal(new Set(limited.stored).size, 2);
  assert.equal(limited.stored.length, 2, "nothing is lost and nothing is sent twice");
  assert.equal((await attempt({ ok: false, status: 400 })).count, 2);
});

test("one process per session keeps trying: the newest takes over and every turn goes out once", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
  const path = join(stateDir, "s.jsonl");
  const stored = [];
  let refused = 0;
  let open = false;
  const fetchImpl = async (url, init) => {
    if (!open) {
      refused++;
      return { ok: false, status: 429, headers: new Headers({ "retry-after": "1" }) };
    }
    stored.push(JSON.parse(init.body).spanId);
    return { ok: true, status: 202 };
  };
  writeFileSync(path, "");
  const running = new Set();
  const all = [];
  for (const name of ["t0", "t1", "t2", "t3"]) {
    appendFileSync(path, event("task_started", { turn_id: name }) + event("task_complete", { turn_id: name }));
    running.add(name);
    all.push(sendKnown({ transcript_path: path, turn_id: name }, () => ({ ...base, stateDir }), { fetchImpl, giveUpMs: 8000, beatMs: 50 }).then(() => running.delete(name)));
    await until(() => running.size === 1 && refused > 0);
    assert.deepEqual([...running], [name], "the older one stops");
  }
  open = true;
  await Promise.all(all);
  assert.equal(stored.length, 8);
  assert.equal(new Set(stored).size, 8);
});

test("a process never sends a turn that is newer than its own, which may have other settings", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
  const path = join(stateDir, "s.jsonl");
  const turn = (name) => event("task_started", { turn_id: name }) + event("user_message", { message: name }) + event("task_complete", { turn_id: name });
  writeFileSync(path, turn("older") + turn("newer"));
  const sent = [];
  rememberContent(`${stateFile({ stateDir }, path)}.content`, "older", "full");
  await runKnown({ transcript_path: path, turn_id: "older" }, { ...base, stateDir }, { fetchImpl: async (url, init) => ({ ok: true, status: 202, sent: sent.push(JSON.parse(init.body).input) }) });
  assert.deepEqual(sent, ["older", "older"]);
});

test("after a switch between full and hidden text nothing made or sent as hidden shows its text", async () => {
  for (const [from, to, change] of [["full", "redacted", "file"], ["full", "redacted", "variable"], ["redacted", "full", "file"], ["redacted", "full", "variable"]]) {
    let open = false;
    let refused = 0;
    const sent = [];
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk)).on("end", () => {
        if (!open) {
          refused++;
          return response.writeHead(429, { "retry-after": "2" }).end();
        }
        sent.push(body);
        response.writeHead(202).end("{}");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const home = mkdtempSync(join(tmpdir(), "home-"));
      const path = join(home, "s.jsonl");
      const settings = (content) => writeFileSync(join(home, ".codex", "uncoil.json"), JSON.stringify({ content }));
      mkdirSync(join(home, ".codex"));
      writeFileSync(path, "");
      const env = { ...process.env, HOME: home, USERPROFILE: home, UNCOIL_API_KEY: "k", UNCOIL_HOST: `http://127.0.0.1:${server.address().port}` };
      delete env.UNCOIL_CODEX_CONTENT;
      const turn = async (name, extra) => {
        appendFileSync(path, event("task_started", { turn_id: name }) + event("user_message", { message: `PROMPT-${name}` }));
        await new Promise((resolve) => {
          const child = spawn(process.execPath, [join(import.meta.dirname, "..", "src", "hook.mjs")], { env: { ...env, ...extra }, stdio: ["pipe", "ignore", "ignore"] });
          child.on("exit", resolve);
          child.stdin.end(JSON.stringify({ transcript_path: path, turn_id: name, cwd: home }));
        });
        appendFileSync(path, event("task_complete", { turn_id: name }));
      };
      if (change === "file") settings(from);
      await turn("a", change === "variable" ? { UNCOIL_CODEX_CONTENT: from } : {});
      await until(() => refused > 0);
      assert.ok(refused > 0);
      if (change === "file") settings(to);
      await turn("b", change === "variable" ? { UNCOIL_CODEX_CONTENT: to } : {});
      await new Promise((resolve) => setTimeout(resolve, 1000));
      open = true;
      await until(() => sent.length >= 4);
      assert.equal(sent.length, 4);
      assert.ok(!sent.join().includes("PROMPT-a"), `${from} to ${to} by ${change}`);
      assert.equal(sent.join().includes("PROMPT-b"), to === "full");
    } finally {
      server.close();
    }
  }
});

test("a process that is overtaken just as it gets the lock gives it back", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
  const path = join(stateDir, "s.jsonl");
  writeFileSync(path, event("task_started", { turn_id: "t" }) + event("task_complete", { turn_id: "t" }));
  const file = stateFile({ stateDir }, path);
  const write = fs.writeFileSync;
  fs.writeFileSync = (to, ...rest) => {
    write(to, ...rest);
    if (to === `${file}.lock`) write(`${file}.note`, `${fs.statSync(path).size} zzz`);
  };
  syncBuiltinESMExports();
  let count = 0;
  try {
    await sendKnown({ transcript_path: path, turn_id: "t" }, () => ({ ...base, stateDir }), { fetchImpl: async () => ({ ok: true, status: 202, count: count++ }), beatMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    fs.writeFileSync = write;
    syncBuiltinESMExports();
  }
  assert.equal(count, 0);
  assert.equal(existsSync(`${file}.lock`), false);
});

test("a turn left at the last moment is not forgotten", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
  const path = join(stateDir, "s.jsonl");
  const stored = [];
  const fetchImpl = async (url, init) => {
    stored.push(JSON.parse(init.body).spanId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { ok: true, status: 202 };
  };
  writeFileSync(path, "");
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    await new Promise((resolve) => setTimeout(resolve, i * 23));
    appendFileSync(path, event("task_started", { turn_id: `t${i}` }) + event("task_complete", { turn_id: `t${i}` }));
    await sendKnown({ transcript_path: path, turn_id: `t${i}` }, () => ({ ...base, stateDir }), { fetchImpl, beatMs: 10 });
  }));
  assert.equal(stored.length, 80);
  assert.equal(new Set(stored).size, 80);
});

test("a lock left behind never blocks a turn, also with a date in the future or when it cannot be removed", async () => {
  for (const leave of [(lock) => { writeFileSync(lock, "x"); utimesSync(lock, new Date(), new Date(Date.now() + 864e5)); }, (lock) => mkdirSync(lock)]) {
    const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
    const path = join(stateDir, "s.jsonl");
    writeFileSync(path, event("task_started", { turn_id: "t" }) + event("task_complete", { turn_id: "t" }));
    leave(`${stateFile({ stateDir }, path)}.lock`);
    let count = 0;
    await sendKnown({ transcript_path: path, turn_id: "t" }, () => ({ ...base, stateDir }), { fetchImpl: async () => ({ ok: true, status: 202, count: count++ }), staleMs: 300 });
    assert.equal(count, 2);
  }
});

test("a turn without a hook of its own is never sent", () => {
  const file = join(mkdtempSync(join(tmpdir(), "uncoil-")), "s.content");
  const ids = ["a", "b", "c", "d"];
  assert.equal(contentOf(file, "full")("a"), "off", "nothing is remembered");
  for (const [turnId, content] of [["a", "full"], ["b", "redacted"], ["d", "off"]]) rememberContent(file, turnId, content);
  assert.deepEqual(ids.map(contentOf(file, "full")), ["full", "redacted", "off", "off"], "c may have been made while tracing was off");
  assert.deepEqual(ids.map(contentOf(file, "redacted")), ["redacted", "redacted", "off", "off"]);
  rememberContent(file, "a", "redacted");
  assert.equal(contentOf(file, "full")("a"), "redacted", "a turn that went on after a switch stays hidden");
});

test("the background process waits through a long silence, because another Stop hook can work for minutes before the end mark", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "uncoil-")), "s.jsonl");
  writeFileSync(path, event("task_started", { turn_id: "t" }));
  mock.timers.enable({ apis: ["setTimeout"] });
  const now = performance.now;
  let clock = 0;
  performance.now = () => clock;
  try {
    const waiting = waitForEnd({ transcript_path: path, turn_id: "t" });
    const pass = async (seconds) => {
      for (const until = clock + seconds * 1000; clock < until; clock += 1000) {
        await new Promise((resolve) => setImmediate(resolve));
        mock.timers.tick(1000);
      }
    };
    await pass(9 * 60);
    appendFileSync(path, event("task_complete", { turn_id: "t" }));
    await pass(5);
    assert.equal(await waiting, true);
  } finally {
    performance.now = now;
    mock.timers.reset();
  }
});

test("without a key a turn is remembered as hidden, and nothing is written for people who never had one", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "uncoil-"));
  assert.equal(madeWith({ ...base, stateDir }), "full");
  assert.equal(madeWith({ ...base, stateDir, apiKey: "" }), "redacted");
  assert.equal(madeWith({ ...base, stateDir: join(stateDir, "none"), apiKey: "" }), undefined);
  assert.equal(madeWith({ ...base, stateDir: join(stateDir, "none"), apiKey: "", enabled: false }), "off");
});

test("a turn made while tracing was off is never sent, also by a later turn, and one that failed while it was on is", async () => {
  const bodies = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk)).on("end", () => {
      bodies.push(body);
      response.writeHead(202).end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const change of ["file", "variable", "variable, with the key gone too"]) {
      for (const switches of [["on", "off", "on"], ["off", "off", "on"], ["on", "unknown", "on"], ["on", "on, failed", "on"], ["on", "off, failed", "on"], ["on", "on, then off", "on"]]) {
        bodies.length = 0;
        const home = mkdtempSync(join(tmpdir(), "home-"));
        const path = join(home, "s.jsonl");
        mkdirSync(join(home, ".codex"));
        writeFileSync(path, "");
        const env = { ...process.env, HOME: home, USERPROFILE: home, UNCOIL_API_KEY: "k", UNCOIL_CODEX_CONTENT: "full", UNCOIL_HOST: `http://127.0.0.1:${server.address().port}` };
        const expected = switches.flatMap((state, i) => (["on", "on, failed"].includes(state) ? [`PROMPT-${i}`, `PROMPT-${i}`] : []));
        const hook = (name, turn_id, on) => {
          if (change === "file") writeFileSync(join(home, ".codex", "uncoil.json"), JSON.stringify({ enabled: on }));
          return new Promise((resolve) => {
            const child = spawn(process.execPath, [join(import.meta.dirname, "..", "src", "hook.mjs")], { env: change === "file" ? env : { ...env, UNCOIL_CODEX_ENABLED: String(on), UNCOIL_API_KEY: !on && change !== "variable" ? "" : "k" }, stdio: ["pipe", "ignore", "ignore"] });
            child.on("exit", resolve);
            child.stdin.end(JSON.stringify({ hook_event_name: name, transcript_path: path, turn_id, cwd: home }));
          });
        };
        for (const [i, state] of switches.entries()) {
          appendFileSync(path, event("task_started", { turn_id: `t${i}` }) + event("user_message", { message: `PROMPT-${i}` }));
          if (state !== "unknown") await hook("UserPromptSubmit", `t${i}`, state.startsWith("on"));
          // Codex runs no Stop hook for a turn that fails or is interrupted.
          if (state !== "unknown" && !state.endsWith("failed")) await hook("Stop", `t${i}`, state === "on");
          appendFileSync(path, event("task_complete", { turn_id: `t${i}` }));
          const due = 2 * switches.slice(0, i + 1).filter((value) => ["on", "on, failed"].includes(value)).length;
          if (state === "on") await until(() => bodies.length >= due);
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.deepEqual(bodies.map((body) => JSON.parse(body).input).sort(), expected, `${switches} by ${change}`);
      }
    }
  } finally {
    server.close();
  }
});
