// Uncoil plugin for OpenCode: sends each finished reply, with its tool calls, to an Uncoil project.
// Single file with no dependencies. Put it in ~/.config/opencode/plugins/ or <project>/.opencode/plugins/.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const HOSTS = { eu: "https://eu.cloud.uncoil.dev", us: "https://us.cloud.uncoil.dev" };

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
};

/** Key saved by `npx @uncoil.dev/sdk login --env-file ~/.uncoil/.env`, shared by every coding-agent plugin. */
function sharedCredentials(home) {
  const out = {};
  try {
    for (const line of readFileSync(join(home, ".uncoil", ".env"), "utf8").split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?(UNCOIL_API_KEY|UNCOIL_REGION)\s*=\s*"?([^"\s]*)"?\s*$/.exec(line);
      if (match) out[match[1]] = match[2];
    }
  } catch { /* no shared sign-in */ }
  return out;
}

export function loadConfig({ env = process.env, home = homedir(), options = {} } = {}) {
  const file = readJson(join(home, ".config", "opencode", "uncoil.json"));
  const shared = sharedCredentials(home);
  const apiKey = env.UNCOIL_API_KEY || options.apiKey || file.apiKey || shared.UNCOIL_API_KEY || "";
  const region = env.UNCOIL_REGION || file.region || shared.UNCOIL_REGION || /^uncoil_sk_live_(eu|us)_/.exec(apiKey)?.[1] || "eu";
  const tags = options.tags ?? file.tags ?? [];
  return {
    apiKey,
    host: (env.UNCOIL_HOST || file.host || HOSTS[region] || HOSTS.eu).replace(/\/+$/, ""),
    enabled: String(env.UNCOIL_OPENCODE_ENABLED ?? file.enabled ?? "true") !== "false",
    environment: env.UNCOIL_ENVIRONMENT || file.environment,
    endUserId: env.UNCOIL_USER_ID || file.userId,
    tags: Array.isArray(tags) ? tags.map(String) : [],
    // Prompts, answers and tool text are only sent when this is "full"; otherwise only their length is.
    content: String(env.UNCOIL_OPENCODE_CONTENT ?? file.content ?? "redacted").trim() === "full" ? "full" : "redacted",
    maxChars: Number(file.maxChars || 20000),
    stateFile: join(home, ".config", "opencode", "uncoil-state.json"),
  };
}

const hash = (...parts) => createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 32);

// Secrets that commonly show up in prompts, tool input and command output, and what each is replaced with.
const SECRETS = [
  // A whole private key, or the start of one whose end was cut off.
  [/-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]{0,30}PRIVATE KEY-----|(?=(?:\s|\\+[nrt])*(?:Proc-Type:|[\w+/=]{16}))[^"]*)/g, "[secret]"],
  // The login in an address. A password may hold "@", so it runs to the last one before the path.
  [/\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s:/@]*:)(?:[^\s"/]{1,400}@|[^\s@]{1,400}@)/gi, "$1[secret]@"],
  [/\b(https?:\/\/)[^\s:/@"'<>]{16,}@/gi, "$1[secret]@"],
  // Links that let anyone who has them post.
  [/(\bhooks\.slack(?:-gov)?\.com\/|\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s"'<>\\]+/gi, "$1[secret]"],
  // The key in an Azure connection string.
  [/\b((?:Account|SharedAccess)Key=)[A-Za-z0-9+/]{20,}={0,2}/g, "$1[secret]"],
  // Keys and tokens with a prefix of their own.
  [/\b(?:uncoil_sk_live_|sk-|[sr]k_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|glpat-|xox[a-z]-|xapp-|pypi-|dop_v1_|shp(?:at|ca|pa|ss)_|hvs\.)[A-Za-z0-9_-]{12,}|\b(?:npm|hf|gsk)_[A-Za-z0-9]{20,}|\bAIza[\w-]{30,}|\bSG\.[\w-]{16,}\.[\w-]{16,}|\blin_api_[A-Za-z0-9]{32,}|\bntn_[A-Za-z0-9]{40,}|\bdapi[a-f0-9]{32}\b|\bsbp_[a-f0-9]{40}|\btvly-(?:dev-|prod-)?[A-Za-z0-9]{24,}|\bpplx-[A-Za-z0-9]{40,}|\br8_[A-Za-z0-9]{37}|\bfigd_[\w-]{40,}|\bPMAK-[a-f0-9]{24}-?[a-f0-9]{34}|\bre_(?=\w{0,32}\d)[A-Za-z0-9]{8}_?[A-Za-z0-9]{24}\b|(?<!\d)\d{8,10}:AA[\w-]{33}(?![\w-])|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[secret]"],
  [/\beyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)*/g, "[secret]"],
  // Sign-in headers. In lower case a token needs a digit, because "bearer" and "basic" are also ordinary words.
  [/\b(Bearer|Basic)\s+(?=[-._~+/A-Za-z0-9]*[0-9._~+/=-])[-._~+/A-Za-z0-9]{16,}=*/g, "$1 [secret]"],
  [/\b(bearer|basic)\s+(?=[-._~+/a-z]*\d)[-._~+/a-z0-9]{16,}=*/gi, "$1 [secret]"],
  [/\b(authorization\\*["']?\s*[=:]\s*\\*["']?(?:[a-z]{1,20}\s+)?)(?=[^\s"',\\]*\d)[^\s"',\\]{8,}/gi, "$1[secret]"],
  [/\b(cookie\\*["']?\s*:\s*\\*["']?)(?=[^\s"'=;]{1,100}=)[^\r\n"'\\]+/gi, "$1[secret]"],
  // Passwords given to a command, as text or as a list of arguments.
  [/((?<![\w-])--?(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|passphrase|token|secret|api-?key|access-key)(?:\s+|\\*["']\s*,\s*(?=\\*["'])))(?!(?:is|was|are|not|or|and|for|to|must|flag|option|argument|required|missing|invalid)\b)(\\"(?:[^"\\]|\\.)*?\\"|"[^"\n]*"|'[^'\n]*'|[^\s"'\\-][^\s"'\\]*)/gi, "$1[secret]"],
  [/(\s(?:-u|--user)[\s=]*\\*["']?[^\s:"'\\/]{1,100}:)(?!\d+\b)[^\s"'\\]+/g, "$1[secret]"],
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\s[^\n|;&]{0,200}?(?<=\s)-p|\bsshpass\s+-p\s*)(?![\s-])(\\*["']?)[^\s"'\\]+/g, "$1$2[secret]"],
  [/\b([A-Z0-9_]{0,40}?(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]{0,40})(\\*["']?\s*[=:]\s*)(?!\d{1,6}\b)(\\"(?:[^"\\]|\\.)*?\\"|"[^"\n]*"|'[^'\n]*'|[^\s"',}\\]+)/gi, "$1$2[secret]"],
];

/** Replaces keys, tokens, passwords and private keys with [secret]. */
export function scrub(text) {
  return SECRETS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/**
 * Scrubs and cuts text to size. It is cut before scrubbing, so a huge tool output cannot make the patterns slow. The 200
 * spare characters are never sent then, because a secret at the cut may be too short to be recognised.
 */
function scrubbed(text, max) {
  const cleaned = scrub(text.slice(0, max + 200));
  return text.length > max + 200 ? cleaned.slice(0, Math.max(0, Math.min(max, cleaned.length - 200))) : cleaned.slice(0, max);
}

/** Text as it is sent: only its length unless full content is turned on, and then cleaned of secrets and cut to size. */
export function shown(value, config, max = config.maxChars) {
  if (value === undefined || value === null || value === "") return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (config.content !== "full") return `[hidden: ${text.length} characters]`;
  const cleaned = scrubbed(text, max);
  return text.length > max ? `${cleaned}\n[cut: ${text.length - max} more characters]` : cleaned;
}

/** The first line of an error, cleaned so it can be sent even when text is hidden: secrets, emails and the home folder are masked. */
export function errorLine(value) {
  const line = String(value ?? "").split("\n").map((part) => part.trim()).find(Boolean);
  if (!line) return undefined;
  const cleaned = scrubbed(line, 400)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/(?:\/(?:home|Users)\/[^/\s'"]+|[A-Za-z]:\\Users\\[^\\\s'"]+)/g, "~");
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}...` : cleaned;
}

const iso = (time) => new Date(typeof time === "number" ? time : Date.now()).toISOString();
const textOf = (parts = []) => parts.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n");

/**
 * Turns a session's messages (as returned by client.session.messages) into spans.
 * Only replies that have finished are included. One run is one user prompt and all the replies it caused.
 * `contentFor` gets the ids of a run's replies and says whether to send it "full" or "redacted", or nothing to leave it out.
 */
export function buildSpans(sessionID, messages, settings, contentFor = () => settings.content) {
  const prompts = new Map();
  for (const m of messages) if (m.info.role === "user") prompts.set(m.info.id, textOf(m.parts));

  const runs = new Map();
  for (const m of messages) {
    if (m.info.role !== "assistant" || !m.info.time?.completed) continue;
    const key = m.info.parentID ?? m.info.id;
    if (!runs.has(key)) runs.set(key, []);
    runs.get(key).push(m);
  }

  const out = [];
  for (const [promptId, replies] of runs) {
    const ids = replies.map((r) => r.info.id);
    const content = contentFor(ids);
    if (!content) continue;
    const config = { ...settings, content };
    const runId = hash(sessionID, promptId);
    const prompt = shown(prompts.get(promptId) ?? "", config);
    const common = { runId, sessionId: sessionID, environment: config.environment, endUserId: config.endUserId, tags: ["opencode", ...config.tags], traceName: "OpenCode turn" };
    const spans = [];
    for (const { info, parts } of replies) {
      const modelSpanId = hash(runId, info.id);
      const answer = shown(textOf(parts), config);
      const failed = info.error ? (info.error.data?.message ?? info.error.name ?? "error") : undefined;
      spans.push({
        ...common,
        spanId: modelSpanId,
        spanType: "llm_call",
        createdAt: iso(info.time.created),
        latencyMs: Math.max(0, info.time.completed - info.time.created),
        modelId: info.modelID,
        input: prompt || "(no prompt text)",
        output: answer || (failed ? "" : "(no text answer)"),
        inputTokens: info.tokens?.input,
        outputTokens: info.tokens?.output,
        costUsd: typeof info.cost === "number" && info.cost > 0 ? info.cost : undefined,
        metadata: { source: "opencode", provider: info.providerID, agent: info.mode },
        ...(failed ? { errorType: String(info.error.name ?? "error"), errorMessage: shown(String(failed), config) } : {}),
      });
      for (const part of parts) {
        if (part.type !== "tool" || !["completed", "error"].includes(part.state?.status)) continue;
        const failedTool = part.state.status === "error";
        spans.push({
          ...common,
          spanId: hash(runId, info.id, part.callID ?? part.id),
          parentSpanId: modelSpanId,
          spanType: "tool_call",
          toolName: part.tool,
          createdAt: iso(part.state.time?.start),
          latencyMs: Math.max(0, (part.state.time?.end ?? 0) - (part.state.time?.start ?? 0)),
          input: shown(part.state.input, config) ?? "",
          output: shown(failedTool ? part.state.error : part.state.output, config) ?? "",
          ...(failedTool ? { errorType: "tool_error", errorMessage: (config.content === "full" ? shown(String(part.state.error ?? "failed"), config) : errorLine(part.state.error)) ?? "failed" } : {}),
        });
      }
    }
    const last = replies[replies.length - 1];
    spans.push({
      ...common,
      spanId: hash(runId, "end"),
      parentSpanId: hash(runId, last.info.id),
      spanType: "run_end",
      createdAt: iso(last.info.time.completed),
      latencyMs: Math.max(0, last.info.time.completed - replies[0].info.time.created),
      input: prompt || "(no prompt text)",
      output: shown(textOf(last.parts), config) || "(no text answer)",
    });
    out.push({ key: `${promptId}:${ids.join(",")}`, ids, content, spans: spans.map((s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined))) });
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function postSpan(config, span, { fetchImpl = fetch, retries = 2 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetchImpl(`${config.host}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify(span),
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) return true;
      if (response.status !== 429 && response.status < 500) return false;
    } catch {
      // network error: try again
    }
    await sleep(300 * (attempt + 1));
  }
  return false;
}

/** The runs that were sent, and per reply that still has to go out whether it was made with "full" or "redacted" text. */
function loadState(file) {
  const data = readJson(file);
  return { sent: new Set(Array.isArray(data.sent) ? data.sent : []), waiting: new Map(Array.isArray(data.waiting) ? data.waiting : []) };
}

/** Reads the file again before each change, because several sessions can finish at the same time. */
function changeState(file, change) {
  try {
    const { sent, waiting } = loadState(file);
    change(sent, waiting);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ sent: [...sent].slice(-2000), waiting: [...waiting].slice(-2000) }));
  } catch {
    // losing this file only risks sending a reply twice, or not at all
  }
}

/**
 * Sends the finished replies of one session that were not sent yet. Never throws. `deps.live` says per reply made
 * while this plugin was running whether that was with "full" or "redacted" text. An older reply only goes out when it is in the state file as waiting: otherwise it
 * may have been made while tracing was off, so it is not sent.
 */
export async function flushSession(sessionID, client, config, deps = {}) {
  try {
    const response = await client.session.messages({ path: { id: sessionID } });
    const messages = response?.data ?? response;
    if (!Array.isArray(messages)) return;
    const { sent, waiting } = loadState(config.stateFile);
    const contentFor = (ids) => {
      const made = ids.map((id) => waiting.get(id) ?? deps.live?.get(id));
      if (!made.every((content) => content && content !== "off")) return undefined;
      return [...made, config.content].every((content) => content === "full") ? "full" : "redacted";
    };
    for (const run of buildSpans(sessionID, messages, config, contentFor)) {
      const key = `${sessionID}:${run.key}`;
      if (sent.has(key)) continue;
      changeState(config.stateFile, (_, waiting) => run.ids.forEach((id) => waiting.set(id, run.content)));
      const results = await Promise.all(run.spans.map((span) => postSpan(config, span, deps)));
      if (results.every(Boolean)) {
        changeState(config.stateFile, (sent, waiting) => {
          sent.add(key);
          run.ids.forEach((id) => waiting.delete(id));
        });
      }
    }
  } catch {
    // tracing must never break a session
  }
}

export const UncoilPlugin = async ({ client } = {}, options = {}) => {
  const on = (config) => config.enabled && Boolean(config.apiKey);
  if (!on(loadConfig({ options }))) return {};
  const live = new Map();
  return {
    event: async ({ event }) => {
      const info = event?.type === "message.updated" ? event.properties?.info : undefined;
      const idle = event?.type === "session.idle" && event.properties?.sessionID;
      if (info?.role !== "assistant" && !idle) return;
      // Read again each time, so switching off or hiding text counts at once, also while OpenCode stays open.
      const config = loadConfig({ options });
      if (info) {
        const before = live.get(info.id);
        // A new reply is first seen unfinished. One that is finished at first sight is a copy, from a forked session.
        if (!before && info.time?.completed) return;
        // A reply keeps the strictest setting it was made with.
        live.set(info.id, !on(config) || before === "off" ? "off" : before === "redacted" ? before : config.content);
      } else if (on(config)) {
        await flushSession(event.properties.sessionID, client, config, { live });
      }
    },
  };
};

export default UncoilPlugin;
