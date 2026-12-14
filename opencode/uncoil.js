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

// Secrets that commonly show up in prompts, tool input and command output.
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:uncoil_sk_live_|sk-|gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\b(Bearer|Basic)\s+(?=[-._~+/A-Za-z0-9]*[0-9._~+/=-])[-._~+/A-Za-z0-9]{16,}=*/g,
  /\b([A-Z0-9_]{0,40}?(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]{0,40})(["']?\s*[=:]\s*)(?!\d{1,6}\b)(\\"(?:[^"\\]|\\.)*?\\"|"[^"\n]*"|'[^'\n]*'|[^\s"',}\\]+)/gi,
  /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@]+@/gi,
];

/** Replaces keys, tokens, passwords and private keys with [secret]. */
export function scrub(text) {
  return SECRETS.reduce(
    (out, pattern, index) =>
      out.replace(pattern, (match, a, b) => (index === 2 ? `${a} [secret]` : index === 3 ? `${a}${b}[secret]` : index === 4 ? `${a}[secret]@` : "[secret]")),
    text,
  );
}

/** Text as it is sent: only its length unless full content is turned on, and then cleaned of secrets and cut to size. */
export function shown(value, config, max = config.maxChars) {
  if (value === undefined || value === null || value === "") return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (config.content !== "full") return `[hidden: ${text.length} characters]`;
  // Cut before scrubbing so a huge tool output cannot make the patterns slow; the 200 spare characters keep a secret at the cut whole.
  const cleaned = scrub(text.slice(0, max + 200));
  return text.length > max ? `${cleaned.slice(0, max)}\n[cut: ${text.length - max} more characters]` : cleaned;
}

/** The first line of an error, cleaned so it can be sent even when text is hidden: secrets, emails and the home folder are masked. */
export function errorLine(value) {
  const line = String(value ?? "").split("\n").map((part) => part.trim()).find(Boolean);
  if (!line) return undefined;
  const cleaned = scrub(line.slice(0, 400))
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/(?:\/(?:home|Users)\/[^/\s'"]+|[A-Za-z]:\\Users\\[^\\\s'"]+)/g, "~");
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}...` : cleaned;
}

const iso = (time) => new Date(typeof time === "number" ? time : Date.now()).toISOString();
const textOf = (parts = []) => parts.filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n");

/**
 * Turns a session's messages (as returned by client.session.messages) into spans.
 * Only replies that have finished are included. One run is one user prompt and all the replies it caused.
 */
export function buildSpans(sessionID, messages, config) {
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
    out.push({ key: `${promptId}:${replies.map((r) => r.info.id).join(",")}`, spans: spans.map((s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined))) });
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

function loadSent(file) {
  const data = readJson(file);
  return new Set(Array.isArray(data.sent) ? data.sent : []);
}

function saveSent(file, sent) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ sent: [...sent].slice(-2000) }));
  } catch {
    // losing this file only risks sending a reply twice
  }
}

/** Sends the finished replies of one session that were not sent yet. Never throws. */
export async function flushSession(sessionID, client, config, deps = {}) {
  try {
    const response = await client.session.messages({ path: { id: sessionID } });
    const messages = response?.data ?? response;
    if (!Array.isArray(messages)) return;
    const sent = loadSent(config.stateFile);
    for (const run of buildSpans(sessionID, messages, config)) {
      const key = `${sessionID}:${run.key}`;
      if (sent.has(key)) continue;
      const results = await Promise.all(run.spans.map((span) => postSpan(config, span, deps)));
      if (results.every(Boolean)) {
        sent.add(key);
        saveSent(config.stateFile, sent);
      }
    }
  } catch {
    // tracing must never break a session
  }
}

export const UncoilPlugin = async ({ client } = {}, options = {}) => {
  const config = loadConfig({ options });
  if (!config.enabled || !config.apiKey) return {};
  return {
    event: async ({ event }) => {
      if (event?.type === "session.idle" && event.properties?.sessionID) {
        await flushSession(event.properties.sessionID, client, config);
      }
    },
  };
};

export default UncoilPlugin;
