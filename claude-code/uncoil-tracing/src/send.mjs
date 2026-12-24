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

/**
 * The first line of a failure's output that says what went wrong, cleaned so it can be sent even when text is hidden:
 * secrets become [secret], emails [email], and the home folder ~. Without it a failed step can't be fixed from Uncoil.
 */
export function errorLine(output) {
  if (typeof output !== "string") return undefined;
  const line = output
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part && !/^Exit code \d+$/.test(part));
  if (!line) return undefined;
  const cleaned = scrubbed(line, 400)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/(?:\/(?:home|Users)\/[^/\s'"]+|[A-Za-z]:\\Users\\[^\\\s'"]+)/g, "~");
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}...` : cleaned;
}

/**
 * What a hidden failed step says: the program a shell step ran last (its first word), its exit code or that
 * permissions blocked it, then the cleaned first error line from errorLine.
 */
const WRAPPERS = new Set(["timeout", "time", "sudo", "env", "nice", "nohup", "exec"]);

export function failureSummary(tool) {
  // A failed subagent call can list every agent name on this machine or repeat the API's error text.
  if (tool.name === "Agent" || tool.name === "Task") return `${tool.name} returned an error`;
  const output = typeof tool.output === "string" ? tool.output : "";
  const command = tool.name === "Bash" && typeof tool.input?.command === "string" ? tool.input.command : "";
  const program = command
    .split(/&&|\|\||[;|\n]/)
    // The shell reports the exit code of the last command that ran, so name the last one; wrappers such as timeout are skipped.
    .map((part) => part.trim().split(/\s+/).filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) && !WRAPPERS.has(word) && !/^-|^\d+[smhd]?$/.test(word))[0] ?? "")
    .map((word) => word.split(/[\\/]/).pop())
    .findLast((word) => word && word !== "cd" && /^[A-Za-z0-9._+-]{1,40}$/.test(word));
  const subject = program ?? tool.name;
  if (/^Permission\b[^\n]*\bdenied\b/i.test(output)) return `${subject} was not allowed to run`;
  const exit = /^Exit code (\d{1,3})\b/.exec(output);
  const head = program ? (exit ? `${program} exited with code ${exit[1]}` : `${program} failed`) : `${tool.name} returned an error`;
  const line = errorLine(output);
  return line ? `${head}: ${line}` : head;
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

const iso = (time, turn) => new Date(time ?? turn.startedAt ?? Date.now()).toISOString();
const withoutEmpty = (spans) => spans.map((span) => Object.fromEntries(Object.entries(span).filter(([, value]) => value !== undefined)));

/** What every span of a turn's run shares. A turn the person did not type belongs to the run it follows. */
function runFields(session, turn, config) {
  const owner = turn.follows ?? turn;
  const sessionId = owner.sessionId ?? session.sessionId;
  return { runId: id(sessionId, owner.id), sessionId, environment: config.environment, endUserId: config.endUserId, tags: ["claude-code", ...(config.repo ? [`repo:${config.repo}`] : []), ...(config.github ? [`github:${config.github}`] : []), ...config.tags], traceName: "Claude Code turn" };
}

/** What else sets the price of a call, in Anthropic's own shape: the cache writes kept for an hour, and fast mode. */
function priced(call) {
  const usage = {
    ...(call.cacheWriteLongTokens ? { cache_creation: { ephemeral_1h_input_tokens: call.cacheWriteLongTokens } } : {}),
    ...(call.fast ? { speed: "fast" } : {}),
  };
  return Object.keys(usage).length ? { usage } : {};
}

function modelSpan(common, turn, call, index, prompt, config) {
  return {
    ...common,
    spanId: id(common.runId, "model", call.id ?? index),
    spanType: "llm_call",
    createdAt: iso(call.startedAt, turn),
    latencyMs: Math.max(0, (call.endedAt ?? 0) - (call.startedAt ?? 0)),
    modelId: call.model,
    input: index === 0 ? prompt : `(step ${index + 1} of the turn)`,
    output: shown(call.text, config) || (call.toolIds.length ? `(called ${call.toolIds.length} tool${call.toolIds.length === 1 ? "" : "s"})` : "(no text answer)"),
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    metadata: {
      source: "claude-code",
      cacheReadTokens: call.cacheReadTokens,
      cacheWriteTokens: call.cacheWriteTokens,
      ...priced(call),
      stopReason: call.stopReason,
    },
  };
}

function toolSpan(common, turn, tool, config) {
  return {
    ...common,
    spanId: id(common.runId, "tool", tool.id),
    parentSpanId: id(common.runId, "model", tool.callId),
    spanType: "tool_call",
    toolName: tool.name,
    createdAt: iso(tool.startedAt, turn),
    latencyMs: Math.max(0, (tool.endedAt ?? 0) - (tool.startedAt ?? 0)),
    input: shown(tool.input, config) ?? "",
    output: shown(tool.output, config) ?? (tool.error ? "" : "(no output)"),
    ...(tool.error ? { errorType: "tool_error", errorMessage: (config.content === "full" && shown(tool.output, config, 500)) || failureSummary(tool) } : {}),
  };
}

/** Spans for one finished turn: one per model call, one per tool call, and a run end. Every span of a turn shares one run id. */
export function turnSpans(session, turn, config) {
  const common = runFields(session, turn, config);
  const prompt = shown(turn.prompt, config) ?? "";
  const answer = shown(turn.answer, config) ?? "";
  const spans = [
    ...turn.calls.map((call, index) => modelSpan(common, turn, call, index, prompt, config)),
    ...turn.tools.map((tool) => toolSpan(common, turn, tool, config)),
  ];
  // The run already ended when its own turn did.
  if (!turn.follows) {
    spans.push({
      ...common,
      spanId: id(common.runId, "end"),
      spanType: "run_end",
      createdAt: iso(turn.endedAt, turn),
      latencyMs: Math.max(0, (turn.endedAt ?? 0) - (turn.startedAt ?? 0)),
      input: prompt,
      output: answer || "(no text answer)",
    });
  }
  return withoutEmpty(spans);
}

/**
 * The span for one subagent model call, placed under the tool call that started the subagent, or for one call that summarized
 * the conversation. Of a summary only fixed words are sent, never the request or the summary itself.
 */
export function agentCallSpans(session, { turn, toolId, subagent, call, index, prompt }, config) {
  const common = runFields(session, turn, config);
  const model = modelSpan(common, turn, call, index, call.summary ? "(Claude Code summarized the conversation)" : (shown(prompt, config) ?? ""), config);
  if (call.summary) model.metadata.purpose = "compact";
  if (call.summary) model.output = "(summary not sent)";
  if (subagent) model.metadata.subagent = true;
  if (toolId) model.parentSpanId = id(common.runId, "tool", toolId);
  return withoutEmpty([model]);
}

/** The span for one tool a subagent used, placed under the model call that asked for it. */
export function agentToolSpans(session, { turn, tool }, config) {
  return withoutEmpty([toolSpan(runFields(session, turn, config), turn, tool, config)]);
}
