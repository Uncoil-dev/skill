import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSpans, errorLine, flushSession, loadConfig, scrub, shown, UncoilPlugin } from "../uncoil.js";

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
  const live = new Map([["a1", "full"]]);
  await flushSession("s1", client, cfg, { fetchImpl, live });
  assert.equal(calls.length, 4);
  await flushSession("s1", client, cfg, { fetchImpl, live });
  assert.equal(calls.length, 4);
});

test("a reply is only sent when it was made with tracing on, and never with more text than it was made with", async () => {
  const history = [];
  const client = { session: { messages: async () => ({ data: history }) } };
  const bodies = [];
  let status = 200;
  const home = mkdtempSync(join(tmpdir(), "oc-"));
  const fetchBefore = globalThis.fetch;
  const envBefore = { ...process.env };
  globalThis.fetch = async (_url, init) => {
    if (status === 200) bodies.push(init.body);
    return { ok: status === 200, status };
  };
  // Every start of OpenCode loads the plugin again, with the settings of that moment.
  const start = (settings) => {
    Object.assign(process.env, { HOME: home, USERPROFILE: home, UNCOIL_API_KEY: "k", UNCOIL_OPENCODE_ENABLED: "true", UNCOIL_OPENCODE_CONTENT: "full" }, settings);
    return UncoilPlugin({ client });
  };
  const say = async (plugin, name) => {
    const reply = { id: `a-${name}`, role: "assistant", sessionID: "s1", parentID: `u-${name}`, modelID: `model-${name}`, tokens: { input: 1, output: 1 }, time: { created: 1000 } };
    await plugin.event?.({ event: { type: "message.updated", properties: { info: { ...reply } } } });
    reply.time = { created: 1000, completed: 2000 };
    history.push({ info: { id: `u-${name}`, role: "user" }, parts: [{ type: "text", text: `prompt-${name}` }] }, { info: reply, parts: [{ type: "text", text: "ok" }] });
    await plugin.event?.({ event: { type: "message.updated", properties: { info: reply } } });
    await plugin.event?.({ event: { type: "session.idle", properties: { sessionID: "s1" } } });
  };
  try {
    await say(await start({ UNCOIL_OPENCODE_ENABLED: "false" }), "off");
    // A forked session announces copies of older replies, which are finished already.
    const forked = await start({});
    await forked.event({ event: { type: "message.updated", properties: { info: history[1].info } } });
    await say(forked, "on");
    status = 400;
    await say(await start({ UNCOIL_OPENCODE_CONTENT: "redacted" }), "hidden");
    status = 200;
    const open = await start({});
    await say(open, "last");
    // Settings changed while OpenCode stays open.
    process.env.UNCOIL_OPENCODE_ENABLED = "false";
    await say(open, "off-later");
    Object.assign(process.env, { UNCOIL_OPENCODE_ENABLED: "true", UNCOIL_OPENCODE_CONTENT: "redacted" });
    status = 400;
    await say(open, "hidden-later");
    status = 200;
    process.env.UNCOIL_OPENCODE_CONTENT = "full";
    await say(open, "end");
  } finally {
    globalThis.fetch = fetchBefore;
    for (const name of ["HOME", "USERPROFILE", "UNCOIL_API_KEY", "UNCOIL_OPENCODE_ENABLED", "UNCOIL_OPENCODE_CONTENT"]) {
      if (envBefore[name] === undefined) delete process.env[name];
      else process.env[name] = envBefore[name];
    }
  }
  const sent = bodies.join("\n");
  assert.ok(!/(prompt|model)-off/.test(sent), "nothing of the reply made while tracing was off");
  assert.ok(["on", "last", "end"].every((name) => sent.includes(`prompt-${name}`)));
  assert.ok(sent.includes("model-hidden") && !sent.includes("prompt-hidden"), "a reply made with hidden text stays hidden");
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
