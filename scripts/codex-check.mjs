// Runs the real Codex CLI once with the plugin as its Stop hook, against a stand-in model server.
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const listen = (handler) => new Promise((done) => {
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk)).on("end", () => handler(request, response, body));
  });
  server.listen(0, "127.0.0.1", () => done(server.address().port));
});
const sent = [];
let opensAt;
const sink = await listen((q, r, body) => {
  opensAt ??= Date.now() + 3000;
  if (Date.now() < opensAt) return r.writeHead(429, { "retry-after": "4" }).end();
  sent.push({ at: Date.now(), ...JSON.parse(body) });
  r.writeHead(202).end("{}");
});
const model = await listen((q, r) => {
  if (q.method !== "POST") return r.writeHead(404).end();
  const item = { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "all finished", annotations: [] }] };
  const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 500 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1010 };
  r.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of [{ type: "response.created", response: { id: "r" } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id: "r", output: [item], usage } }]) r.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  r.end();
});
const home = mkdtempSync(join(tmpdir(), "codex-check-"));
const project = join(home, "project");
mkdirSync(project);
writeFileSync(join(home, "config.toml"), `model="gpt-5.4"
model_provider="fake"
approval_policy="never"
sandbox_mode="danger-full-access"
[model_providers.fake]
name="fake"
base_url="http://127.0.0.1:${model}/v1"
wire_api="responses"
[[hooks.Stop]]
[[hooks.Stop.hooks]]
type="command"
command='node "${resolve("codex/uncoil/src/hook.mjs")}"'
`);
const env = { ...process.env, CODEX_HOME: home, HOME: home, USERPROFILE: home, UNCOIL_API_KEY: "k", UNCOIL_HOST: `http://127.0.0.1:${sink}` };
const codex = spawn(process.env.CODEX || "codex", ["exec", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "hello"], { cwd: project, env, shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] });
let out = "";
for (const stream of [codex.stdout, codex.stderr]) stream.on("data", (chunk) => (out += chunk));
const code = await new Promise((done) => codex.on("exit", done));
const ended = Date.now();
await new Promise((done) => setTimeout(done, 12000));
console.log(out.slice(-1500));
console.log(`${process.platform}: codex exit ${code}`);
for (const span of sent) console.log(span.spanType, span.inputTokens ?? "", `${span.at - ended} ms after Codex ended`);
process.exit(sent.map((span) => span.spanType).sort().join() === "llm_call,run_end" && sent.some((span) => span.inputTokens === 1000) ? 0 : 1);
