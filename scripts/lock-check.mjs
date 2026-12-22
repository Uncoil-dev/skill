// Repeats "three hooks for one turn" and prints what happened when the turn was late.
import { spawn } from "node:child_process";
import http from "node:http";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const event = (type, payload) => `${JSON.stringify({ timestamp: "2026-06-03T10:00:00.000Z", type: "event_msg", payload: { type, ...payload } })}\n`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function round(n) {
  const sent = [];
  const server = http.createServer((q, r) => { let b = ""; q.on("data", (c) => (b += c)).on("end", () => { sent.push(Date.now()); r.writeHead(202).end("{}"); }); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const home = mkdtempSync(join(tmpdir(), "lock-"));
  const path = join(home, "s.jsonl");
  writeFileSync(path, event("task_started", { turn_id: "t" }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, UNCOIL_API_KEY: "k", UNCOIL_CODEX_DEBUG: "true", LOCK_LOG: join(home, "lock.log"), UNCOIL_HOST: `http://127.0.0.1:${server.address().port}` };
  const hook = () => new Promise((done) => { const c = spawn(process.execPath, [resolve("codex/uncoil/src/hook.mjs")], { env, stdio: ["pipe", "ignore", "ignore"] }); c.on("exit", done); c.stdin.end(JSON.stringify({ transcript_path: path, turn_id: "t", cwd: home })); });
  await hook(); await sleep(600); appendFileSync(path, event("token_count", {})); await Promise.all([hook(), hook()]);
  appendFileSync(path, event("task_complete", { turn_id: "t" }));
  const t = Date.now();
  while (sent.length < 2 && Date.now() - t < 40000) await sleep(50);
  const took = Date.now() - t;
  await sleep(1500);
  let log = ""; try { log = readFileSync(env.LOCK_LOG, "utf8"); } catch {}
  const odd = took > 4000 || sent.length !== 2;
  console.log(`round ${n}: ${sent.length} posts, ${took} ms${/E[A-Z]+/.test(log) ? `, errors ${[...new Set(log.match(/\w+ E[A-Z]+/g))].join(", ")}` : ""}${odd ? `\n${log}\n${readdirSync(join(home, ".codex", "uncoil-state"))}` : ""}`);
  server.close();
  return odd;
}
let odd = 0;
for (let i = 0; i < 8; i++) odd += (await Promise.all([0, 1, 2, 3].map((k) => round(i * 4 + k)))).filter(Boolean).length;
console.log(`late or wrong: ${odd} of 32`);
process.exit(odd ? 1 : 0);
