import { createHash } from "node:crypto";

export const id = (...parts) => createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 32);

export function clip(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text;
}

const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));

/** Posts one span. Retries rate limits and server errors; returns true when Uncoil accepted it. */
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

/** Spans for one finished turn: one per model call, one per tool call, and a run end. Every span of a turn shares one run id. */
export function turnSpans(session, turn, config) {
  const runId = id(session.sessionId, turn.id);
  const common = { runId, sessionId: session.sessionId, environment: config.environment, endUserId: config.endUserId, tags: ["claude-code", ...(config.repo ? [`repo:${config.repo}`] : []), ...config.tags], traceName: "Claude Code turn" };
  const prompt = clip(turn.prompt, config.maxChars) ?? "";
  const answer = clip(turn.answer, config.maxChars) ?? "";
  const iso = (time) => new Date(time ?? turn.startedAt ?? Date.now()).toISOString();
  const spans = [];
  turn.calls.forEach((call, index) => {
    spans.push({
      ...common,
      spanId: id(runId, "model", call.id ?? index),
      spanType: "llm_call",
      createdAt: iso(call.startedAt),
      latencyMs: Math.max(0, (call.endedAt ?? 0) - (call.startedAt ?? 0)),
      modelId: call.model,
      input: index === 0 ? prompt : `(step ${index + 1} of the turn)`,
      output: clip(call.text, config.maxChars) || (call.toolIds.length ? `(called ${call.toolIds.length} tool${call.toolIds.length === 1 ? "" : "s"})` : "(no text answer)"),
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      metadata: { source: "claude-code", cacheReadTokens: call.cacheReadTokens, cacheWriteTokens: call.cacheWriteTokens, stopReason: call.stopReason },
    });
  });
  for (const tool of turn.tools) {
    spans.push({
      ...common,
      spanId: id(runId, "tool", tool.id),
      parentSpanId: id(runId, "model", tool.callId),
      spanType: "tool_call",
      toolName: tool.name,
      createdAt: iso(tool.startedAt),
      latencyMs: Math.max(0, (tool.endedAt ?? 0) - (tool.startedAt ?? 0)),
      input: clip(tool.input, config.maxChars) ?? "",
      output: clip(tool.output, config.maxChars) ?? (tool.error ? "" : "(no output)"),
      ...(tool.error ? { errorType: "tool_error", errorMessage: clip(tool.output, 500) || "tool returned an error" } : {}),
    });
  }
  spans.push({
    ...common,
    spanId: id(runId, "end"),
    spanType: "run_end",
    createdAt: iso(turn.endedAt),
    latencyMs: Math.max(0, (turn.endedAt ?? 0) - (turn.startedAt ?? 0)),
    input: prompt,
    output: answer || "(no text answer)",
  });
  return spans.map((span) => Object.fromEntries(Object.entries(span).filter(([, value]) => value !== undefined)));
}
