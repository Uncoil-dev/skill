import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";

const pendingFile = (home) => join(home, ".claude", "uncoil-state", "connect.json");
const settingsFile = (home) => join(home, ".claude", "uncoil.json");

async function post(fetchImpl, url, body) {
  const response = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  let data = null;
  try { data = await response.json(); } catch { /* not JSON */ }
  return { status: response.status, data };
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/**
 * Runs at session start. With no project key, it starts a browser sign-in and returns the message to show,
 * so connecting takes one click instead of copying a key. Returns undefined when nothing needs saying.
 */
export async function startConnect({ config = loadConfig(), home = homedir(), fetchImpl = fetch, now = Date.now, open = openBrowser, poll = spawnPoller } = {}) {
  if (!config.enabled || config.apiKey) return undefined;
  const pending = readJson(pendingFile(home));
  if (pending && pending.expiresAt > now()) return `Connect Uncoil to see this session's cost and steps: ${pending.verificationUrl}`;

  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const started = await post(fetchImpl, `${config.host}/api/cli/login/start`, {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    newProjectName: config.repo || "claude-code",
  });
  if (started.status !== 200 || !started.data?.deviceCode) return undefined;
  const { deviceCode, verificationUrl, expiresAt } = started.data;
  mkdirSync(join(home, ".claude", "uncoil-state"), { recursive: true });
  writeFileSync(pendingFile(home), JSON.stringify({ host: config.host, deviceCode, verificationUrl, expiresAt, privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) }), { mode: 0o600 });
  // The browser opens on its own only the first time; later sessions just show the link, so an ignored sign-in never nags.
  const opened = join(home, ".claude", "uncoil-state", "connect-opened");
  if (!readJson(opened)) { writeFileSync(opened, "true"); open(verificationUrl); }
  poll(home);
  return `Connect Uncoil to see this session's cost and steps: ${verificationUrl} (sign up or sign in, then approve; tracing starts on its own).`;
}

/** Waits for the browser approval, then saves the key to ~/.claude/uncoil.json. The key is never printed. */
export async function finishConnect({ home = homedir(), fetchImpl = fetch, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const pending = readJson(pendingFile(home));
  if (!pending) return "none";
  const done = (result) => { rmSync(pendingFile(home), { force: true }); return result; };
  while (now() < pending.expiresAt + 60_000) {
    await sleep(3000);
    let polled;
    try { polled = await post(fetchImpl, `${pending.host}/api/cli/login/poll`, { deviceCode: pending.deviceCode }); } catch { continue; }
    const status = polled.data?.status;
    if (status === "pending" || polled.status === 429 || polled.status >= 500) continue;
    if (status !== "approved") return done(status ?? "failed");
    let apiKey;
    try {
      apiKey = privateDecrypt({ key: pending.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(polled.data.encryptedKey, "base64")).toString("utf8");
    } catch {
      return done("failed");
    }
    const settings = readJson(settingsFile(home)) ?? {};
    writeFileSync(settingsFile(home), JSON.stringify({ ...settings, api_key: apiKey, host: pending.host }, null, 2), { mode: 0o600 });
    return done("approved");
  }
  return done("expired");
}

function openBrowser(url) {
  try {
    const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch { /* the link is shown too */ }
}

function spawnPoller() {
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--poll"], { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch { /* the next session starts it again */ }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--poll")) {
    await finishConnect().catch(() => {});
  } else {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    let input = {};
    try { input = JSON.parse(raw); } catch { /* no hook input */ }
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const message = await startConnect({ config: loadConfig({ cwd }) }).catch(() => undefined);
    if (message) process.stdout.write(JSON.stringify({ systemMessage: message }));
  }
}
