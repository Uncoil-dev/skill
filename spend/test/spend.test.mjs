import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autopsy, groupBy } from "../src/analyze.mjs";
import { main, parseArgs } from "../src/cli.mjs";
import { costOf } from "../src/prices.mjs";
import { render } from "../src/report.mjs";
import { parseClaude, parseCodex, readAll } from "../src/read.mjs";
import { send, spansFor } from "../src/send.mjs";

const jl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n");
const asst = (t, id, usage, extra = {}) => ({ type: "assistant", sessionId: "s1", uuid: `u-${id}-${t}`, cwd: "/work/shop", timestamp: t, message: { id, model: "claude-sonnet-5-5", content: [], usage }, ...extra });
const prompt = (t, uuid, text) => ({ type: "user", sessionId: "s1", uuid, cwd: "/work/shop", timestamp: t, message: { content: text } });

const claude = jl(
  prompt("2026-12-01T10:00:00Z", "p1", "Fix the checkout bug"),
  asst("2026-12-01T10:00:01Z", "m1", { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000, output_tokens: 5 }),
  asst("2026-12-01T10:00:02Z", "m1", { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000, output_tokens: 300 }),
  asst("2026-12-01T10:01:00Z", "m2", { input_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 100, output_tokens: 50 }),
  prompt("2026-12-01T10:30:00Z", "p2", "Now add tests"),
  asst("2026-12-01T10:30:05Z", "m3", { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 20100, output_tokens: 80 }),
  asst("2026-12-01T10:30:06Z", "m4", { input_tokens: 100, output_tokens: 100 }, { isSidechain: true }),
);

test("a model reply that logs usage twice counts once, and subagent calls are kept apart", () => {
  const calls = parseClaude(claude, "s1.jsonl");
  assert.equal(calls.length, 4);
  const m1 = calls.find((c) => c.callId === "m1");
  assert.equal(m1.output, 300);
  assert.equal(m1.cacheWrite, 20000);
  assert.equal(calls.filter((c) => c.agent).length, 1);
  assert.equal(m1.turn, "Fix the checkout bug");
});

test("cost: cache reads are cheap, cache writes cost 25% more than input", () => {
  // sonnet-5-5: $2 in, $10 out, $0.1 cached per million
  assert.equal(costOf("claude-sonnet-5-5-20261201", { input: 1e6 }), 2);
  assert.equal(costOf("claude-sonnet-5-5", { cacheRead: 1e6 }), 0.1);
  assert.equal(costOf("claude-sonnet-5-5", { cacheWrite: 1e6 }), 2.5);
  assert.equal(costOf("claude-sonnet-5-5", { cacheWrite: 1e6, cacheWriteLong: 1e6 }), 4, "writes kept for an hour cost twice the input price");
  assert.equal(costOf("some-new-model", { input: 5 }), undefined);
});

test("fast mode costs twice the normal price, cached tokens included, and is unknown where no price is published", () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  // The numbers Claude Code 2.1.356 reports itself for these tokens.
  near(costOf("claude-opus-5-5", { input: 1008, output: 108, cacheRead: 10, cacheWrite: 300, cacheWriteLong: 200, fast: true }), 0.016588);
  near(costOf("claude-fable-5-2", { input: 1010, output: 110, cacheRead: 10, cacheWrite: 300, cacheWriteLong: 200, fast: true }), 0.033364);
  assert.equal(costOf("claude-sonnet-5-6", { input: 5, fast: true }), undefined);
  const [call] = parseClaude(jl(prompt("2026-12-01T10:00:00Z", "p1", "Go"), asst("2026-12-01T10:00:01Z", "m1", { input_tokens: 10, output_tokens: 5, speed: "fast" })));
  assert.equal(call.fast, true);
  assert.deepEqual(spansFor([{ ...call, complete: true }])[0].metadata.usage, { speed: "fast" });
});

test("a model never takes another model's price, and long prompts use the higher rate", () => {
  assert.equal(costOf("claude-opus-5-6", { input: 1e5, output: 1e5 }), 2.4);
  assert.equal(costOf("claude-opus-5-6-20261215[1m]", { input: 1e5 }), costOf("claude-opus-5-6", { input: 1e5 }));
  assert.equal(costOf("gpt-5.1-codex-mini", { input: 1e6 }), 0.25);
  for (const model of ["claude-opus-5-7", "claude-opus-5-6-mini", "gpt-5.6-nova", "gpt-5.5-pro", "o3-pro", "constructor"]) assert.equal(costOf(model, { input: 5 }), undefined, model);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(costOf("claude-haiku-5-5", { input: 40_000, cacheRead: 60_000 }), 0.0046);
  near(costOf("claude-haiku-5-5", { input: 40_001, cacheRead: 60_000 }), 0.0230005);
  near(costOf("gpt-6.2-sol", { input: 300_000, output: 1000 }), 1.215);
  near(costOf("gpt-5.4-mini", { input: 300_000 }), 0.225);
  const calls = parseClaude(claude.replaceAll("claude-sonnet-5-5", "claude-opus-9")).map((c) => ({ ...c, repo: "shop", cost: costOf(c.model, c) }));
  const text = render(calls, { by: "model" });
  assert.match(text, /no known price: claude-opus-9 \(4 calls\)/);
  assert.match(text, /unknown/);
  assert.ok(!text.includes("$0.000"));
});

test("a cache rewrite after 5+ idle minutes is called out with what it cost; a quick follow-up is not", () => {
  const calls = parseClaude(claude).map((c) => ({ ...c, cost: costOf(c.model, c) }));
  const { findings } = autopsy(calls);
  const cold = findings.find((f) => f.kind === "cold-cache");
  assert.equal(cold.count, 1);
  assert.equal(cold.detail[0].gapMin, 29);
  // 20,100 tokens * ($2 * 1.25 - $0.1) per million
  assert.ok(Math.abs(cold.cost - (20100 * 2.4) / 1e6) < 1e-9);
  const long = autopsy(calls.map((c) => ({ ...c, cacheWriteLong: c.cacheWrite }))).findings.find((f) => f.kind === "cold-cache");
  assert.ok(Math.abs(long.cost - (20100 * 3.9) / 1e6) < 1e-9, "writes kept for an hour cost twice the input price");
});

test("codex: cached tokens are split out of input and a repeated reading is not counted twice", () => {
  const text = jl(
    { timestamp: "2026-12-02T09:00:00Z", type: "session_meta", payload: { id: "c1", cwd: "/work/api" } },
    { timestamp: "2026-12-02T09:00:01Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    { timestamp: "2026-12-02T09:00:01Z", type: "turn_context", payload: { model: "gpt-5.4" } },
    { timestamp: "2026-12-02T09:00:02Z", type: "event_msg", payload: { type: "user_message", message: "list files" } },
    { timestamp: "2026-12-02T09:00:03Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 }, total_token_usage: { total_tokens: 1050 } } } },
    { timestamp: "2026-12-02T09:00:04Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 }, total_token_usage: { total_tokens: 1050 } } } },
  );
  const calls = parseCodex(text);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].input, calls[0].cacheRead, calls[0].output, calls[0].turn], [400, 600, 50, "list files"]);
});

test("codex: the newest session files show what was asked and give the same steps as the plugin", async () => {
  const { parseTranscript } = await import("../../codex/uncoil/src/parse.mjs");
  const { turnSpans } = await import("../../codex/uncoil/src/send.mjs");
  const text = readFileSync(new URL("../../codex/uncoil/test/fixtures/codex-0.179.jsonl", import.meta.url), "utf8");
  const calls = parseCodex(text);
  assert.deepEqual([...new Set(calls.map((c) => c.turn))].slice(0, 2), ["QUESTIONTEXT", "FIRSTQ"]);
  const key = (span) => [span.spanId, span.createdAt, span.inputTokens, span.outputTokens, span.metadata.cacheReadTokens];
  const session = parseTranscript(text);
  const plugin = new Map(session.turns.map((turn) => turnSpans(session, turn, { tags: [], maxChars: 100 })[0]).map((span) => [span.spanId, key(span)]));
  const mine = spansFor(calls, 0).map(key);
  assert.ok(mine.length >= 2);
  for (const span of mine) assert.deepEqual(span, plugin.get(span[0]));
});

test("codex: cache writes are split out of input, cost 25% more from GPT-5.6 on, and are not called a lapsed cache", () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  const reading = (t, total) => ({ timestamp: t, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100_000, cached_input_tokens: 60_000, cache_write_input_tokens: 30_000, output_tokens: 1000 }, total_token_usage: { total_tokens: total } } } });
  const text = jl(
    { timestamp: "2026-12-02T09:00:00Z", type: "session_meta", payload: { id: "c1" } },
    { timestamp: "2026-12-02T09:00:01Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    { timestamp: "2026-12-02T09:00:01Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } },
    reading("2026-12-02T09:00:03Z", 101_000),
    reading("2026-12-02T09:20:03Z", 202_000),
  );
  const calls = parseCodex(text).map((c) => ({ ...c, cost: costOf(c.model, c) }));
  assert.deepEqual([calls[0].input, calls[0].cacheRead, calls[0].cacheWrite], [10_000, 60_000, 30_000]);
  // gpt-5.6-sol: $5 in, $30 out, $0.5 cached, $6.25 cache write per million
  near(calls[0].cost, 0.05 + 0.03 + 0.1875 + 0.03);
  near(costOf("gpt-5.4", { cacheWrite: 1e5 }), 0.25);
  assert.deepEqual(autopsy(calls).findings.filter((f) => f.kind === "cold-cache"), []);
});

test("end to end: reads both tools from disk, groups by day, repo and session", async () => {
  const home = mkdtempSync(join(tmpdir(), "spend-"));
  mkdirSync(join(home, ".claude", "projects", "shop"), { recursive: true });
  writeFileSync(join(home, ".claude", "projects", "shop", "s1.jsonl"), claude);
  const calls = readAll({ home, since: Date.parse("2026-11-01") });
  assert.equal(calls.length, 4);
  assert.equal(groupBy(calls, "day")[0].key, "2026-12-01");
  assert.equal(groupBy(calls, "repo")[0].key, "shop");
  assert.equal(groupBy(calls, "session").length, 1);
  const lines = [];
  await main(["--since", "2026-11-01", "--by", "repo"], { out: (s) => lines.push(s), home });
  assert.match(lines.join("\n"), /Spend \(list price\)/);
  assert.match(lines.join("\n"), /cold-cache/);
});

test("send uses the tracing plugins' ids, so a turn they already sent is updated and never double counted", async () => {
  const calls = parseClaude(claude).map((c) => ({ ...c, repo: "shop" }));
  const spans = spansFor(calls);
  assert.equal(spans.length, 4);
  assert.equal(spans.find((s) => s.tags.includes("repo:shop")).input, "[not sent]");
  const seen = [];
  const r = await send(calls, { apiKey: "k", host: "https://x", fetchImpl: async (url, init) => (seen.push({ url, auth: init.headers.authorization }), { ok: true }) });
  assert.deepEqual(r, { sent: 4, failed: 0 });
  const { createHash } = await import("node:crypto");
  const id = (...a) => createHash("sha1").update(a.join("|")).digest("hex").slice(0, 32);
  const runId = id("s1", "p1");
  assert.equal(spans[0].runId, runId);
  assert.equal(spans[0].spanId, id(runId, "model", "m1"));
  assert.equal(seen[0].url, "https://x/api/ingest");
  assert.equal(seen[0].auth, "Bearer k");
});

test("send gives every call the id and start time the tracing plugins give it", async () => {
  const claudePlugin = "../../claude-code/uncoil-tracing";
  const plugin = { ...(await import(`${claudePlugin}/src/parse.mjs`)), ...(await import(`${claudePlugin}/src/send.mjs`)) };
  const codexPlugin = { ...(await import("../../codex/uncoil/src/parse.mjs")), ...(await import("../../codex/uncoil/src/send.mjs")) };
  const config = { content: "redacted", tags: [], maxChars: 100 };
  const key = (span) => `${span.runId} ${span.spanId} ${span.createdAt} ${span.inputTokens} ${span.metadata.cacheReadTokens} ${span.metadata.cacheWriteTokens} ${span.outputTokens}`;
  const models = (spans) => spans.filter((span) => span.spanType === "llm_call").map(key).sort();

  const agentUse = { content: [{ type: "tool_use", id: "t1", name: "Agent", input: {} }], stop_reason: "tool_use" };
  const starts = asst("2026-12-01T10:00:03Z", "m1", { input_tokens: 10, output_tokens: 5 });
  Object.assign(starts.message, agentUse);
  const text = jl(prompt("2026-12-01T10:00:00Z", "p1", "Go"), starts, { type: "user", timestamp: "2026-12-01T10:00:09Z", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }, asst("2026-12-01T10:00:12Z", "m2", { input_tokens: 20, output_tokens: 5 }), prompt("2026-12-01T10:01:00Z", "p2", "Next"));
  const agents = [{ id: "a1", meta: { toolUseId: "t1", finished: true }, text: jl(prompt("2026-12-01T10:00:04Z", "ap1", "Look"), asst("2026-12-01T10:00:06Z", "am1", { input_tokens: 5000, output_tokens: 5 })) }, { summaries: true, text: jl(
    { uuid: "c1", timestamp: "2026-12-01T10:00:13Z", attachment: { type: "model_call", source: "compact", sent: { model: "claude-sonnet-5-5", from: { runs: [{ count: 3 }] } } } },
    { uuid: "c2", parentUuid: "c1", timestamp: "2026-12-01T10:00:15Z", attachment: { type: "model_call", source: "compact", came: { usage: { input_tokens: 7000, output_tokens: 9, speed: "fast" } } } },
  ) }];
  const session = plugin.parseTranscript(text, agents);
  const sent = [...session.turns.flatMap((turn) => plugin.turnSpans(session, turn, config)), ...session.agentCalls.flatMap((item) => plugin.agentCallSpans(session, item, config))];
  const mine = spansFor(parseClaude(text, "s1.jsonl", agents));
  assert.equal(mine.length, 4);
  assert.deepEqual(models(mine), models(sent));
  const compact = mine.find((span) => span.inputTokens === 7000).metadata;
  assert.deepEqual([compact.purpose, compact.subagent, compact.usage], ["compact", false, { speed: "fast" }]);

  const codexText = readFileSync(new URL("../../codex/uncoil/test/fixtures/basic.jsonl", import.meta.url), "utf8");
  const codexSession = codexPlugin.parseTranscript(codexText);
  const codexSpans = spansFor(parseCodex(codexText));
  assert.ok(codexSpans.length > 0);
  assert.ok([...mine, ...codexSpans].every((span) => span.latencyMs >= 0), "Uncoil refuses a step without a duration");
  assert.deepEqual(models(codexSpans), models(codexSession.turns.filter((turn) => turn.done).flatMap((turn) => codexPlugin.turnSpans(codexSession, turn, config))));
  assert.equal(spansFor(parseCodex(codexText.split("\n").filter((line) => !line.includes("task_complete")).join("\n")), 0).length, 0, "an unfinished Codex turn waits");
  assert.equal(spansFor(parseCodex(codexText.replaceAll("task_complete", "turn_aborted")), 0).length, codexSpans.length, "an interrupted Codex turn does not");
});

test("a subagent belongs to the prompt that started it, and calls copied into a forked session count once", () => {
  const home = mkdtempSync(join(tmpdir(), "spend-"));
  const dir = join(home, ".claude", "projects", "shop");
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
  const text = jl(prompt("2026-12-01T10:00:00Z", "p1", "Fix it"), asst("2026-12-01T10:00:01Z", "m1", { input_tokens: 10, output_tokens: 5 }));
  writeFileSync(join(dir, "s1.jsonl"), text);
  writeFileSync(join(dir, "s2.jsonl"), text.replaceAll('"sessionId":"s1"', '"sessionId":"s2"'));
  writeFileSync(join(dir, "s1", "subagents", "agent-a1.jsonl"), jl({ ...asst("2026-12-01T10:00:02Z", "am1", { input_tokens: 5000, output_tokens: 5 }), isSidechain: true }));
  const calls = readAll({ home, tool: "claude" });
  assert.deepEqual(calls.map((c) => [c.callId, c.agent, c.turn]), [["m1", false, "Fix it"], ["am1", true, "Fix it"]]);
});

test("send leaves out what an older plugin stored under another id: a reply to a finish notice and a fork's copied history", () => {
  const home = mkdtempSync(join(tmpdir(), "spend-"));
  const dir = join(home, ".claude", "projects", "shop");
  const state = join(home, ".claude", "uncoil-state");
  mkdirSync(dir, { recursive: true });
  mkdirSync(state, { recursive: true });
  const first = [prompt("2026-12-01T10:00:00Z", "p1", "Go"), asst("2026-12-01T10:00:01Z", "m1", { input_tokens: 10, output_tokens: 5 })];
  const notice = { ...prompt("2026-12-01T10:01:00Z", "n1", "<task-notification>"), origin: { kind: "task-notification" } };
  writeFileSync(join(dir, "s1.jsonl"), jl(...first, notice, asst("2026-12-01T10:01:01Z", "m2", { input_tokens: 20, output_tokens: 5 })));
  const copied = first.map((line) => ({ ...line, sessionId: "s3", uuid: line.uuid.replace("p1", "q1"), ...(line.message.id ? { requestSessionId: "s0", message: { ...line.message, id: "m3" } } : {}) }));
  writeFileSync(join(dir, "s3.jsonl"), jl(...copied));
  const sends = () => spansFor(readAll({ home, tool: "claude" })).map((span) => span.inputTokens).sort();
  assert.deepEqual(sends(), [10, 10, 20]);
  writeFileSync(join(state, `${"a".repeat(32)}.json`), JSON.stringify({ turns: ["p1", "n1"], spans: [] }));
  writeFileSync(join(state, `${"b".repeat(32)}.json`), JSON.stringify(["q1"]));
  assert.deepEqual(sends(), [10], "only the call whose id did not change");
  assert.equal(readAll({ home, tool: "claude" }).length, 3, "the report still counts them");
});

test("bad options give a clear message", () => {
  assert.throws(() => parseArgs(["--tool", "vim"]), /--tool/);
  assert.throws(() => parseArgs(["--nope"]), /Unknown option/);
});
