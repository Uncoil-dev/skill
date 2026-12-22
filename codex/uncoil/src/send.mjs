import { createHash } from "node:crypto";

export const id = (...parts) => createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 32);

export function clip(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text;
}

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
