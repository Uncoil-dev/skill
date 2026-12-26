import { createHash } from "node:crypto";

export const id = (...parts) => createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 32);

export function clip(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text;
}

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

const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));

/**
 * Posts one span. Retries server errors and network failures, but never a rate limit:
 * it returns { retryAfter } then, so the caller stops sending until Uncoil is ready again.
 * Returns "sent" when Uncoil accepted the span, "failed" when it refused it, "unreachable" when every try hit a server
 * error or no connection, and "timeout" when Uncoil did not answer. A timeout is not retried, because the person is waiting.
 */
export async function postSpan(config, span, { fetchImpl = fetch, retries = 2 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(300 * attempt);
    try {
      const response = await fetchImpl(`${config.host}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify(span),
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) return "sent";
      if (response.status === 429) {
        const seconds = Number(response.headers?.get?.("retry-after"));
        return { retryAfter: Number.isFinite(seconds) && seconds > 0 ? seconds : 60 };
      }
      if (response.status < 500) return "failed";
    } catch (error) {
      if (error?.name === "TimeoutError") return "timeout";
      // network error: try again
    }
  }
  return "unreachable";
}

/** Spans for one finished turn. Every span of a turn shares one run id. */
export function turnSpans(session, turn, config) {
  const runId = id(session.sessionId, turn.id);
  const modelSpanId = id(runId, "model");
  const common = { runId, sessionId: session.sessionId, environment: config.environment, endUserId: config.endUserId, tags: ["codex", ...(config.repo ? [`repo:${config.repo}`] : []), ...config.tags], traceName: "Codex turn" };
  const prompt = shown(turn.prompt, config) ?? "";
  const answer = shown(turn.answer, config) ?? "";
  const latency = Math.max(0, (turn.endedAt ?? 0) - (turn.startedAt ?? 0));
  const spans = [
    {
      ...common,
      spanId: modelSpanId,
      spanType: "llm_call",
      createdAt: new Date(turn.startedAt ?? Date.now()).toISOString(),
      latencyMs: latency,
      modelId: turn.model,
      input: prompt,
      output: answer || "(no text answer)",
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      // Both are part of inputTokens. Uncoil prices them at the model's cache rates.
      metadata: { source: "codex", provider: session.provider, cacheReadTokens: turn.cacheReadTokens, cacheWriteTokens: turn.cacheWriteTokens },
    },
  ];
  turn.tools.forEach((tool, index) => {
    spans.push({
      ...common,
      spanId: id(runId, "tool", tool.callId ?? index),
      parentSpanId: modelSpanId,
      spanType: "tool_call",
      toolName: tool.name,
      createdAt: new Date(tool.startedAt ?? turn.startedAt ?? Date.now()).toISOString(),
      latencyMs: Math.max(0, (tool.endedAt ?? 0) - (tool.startedAt ?? 0)),
      input: shown(tool.input, config) ?? "",
      output: shown(tool.output, config) ?? (tool.error ? "" : "(no output)"),
      ...(tool.error ? { errorType: "tool_error", errorMessage: tool.error } : {}),
    });
  });
  spans.push({
    ...common,
    spanId: id(runId, "end"),
    parentSpanId: modelSpanId,
    spanType: "run_end",
    createdAt: new Date(turn.endedAt ?? Date.now()).toISOString(),
    latencyMs: latency,
    input: prompt,
    output: answer || "(no text answer)",
  });
  return spans.map((span) => Object.fromEntries(Object.entries(span).filter(([, value]) => value !== undefined)));
}
