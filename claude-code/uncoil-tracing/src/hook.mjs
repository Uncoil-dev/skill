import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { contentOf, madeWith, rememberContent } from "./content.mjs";
import { parseTranscript } from "./parse.mjs";
import { id, postSpan, turnSpans } from "./send.mjs";

function stateFile(config, transcriptPath) {
  return join(config.stateDir, `${id(transcriptPath)}.json`);
}

/** Finished turns, spans already accepted from unfinished ones, and when a rate limit ends. */
function readState(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    // Older versions saved only the list of finished turns.
    if (Array.isArray(raw)) return { turns: new Set(raw), spans: new Set(), pausedUntil: 0 };
    return { turns: new Set(raw.turns ?? []), spans: new Set(raw.spans ?? []), pausedUntil: Number(raw.pausedUntil) || 0 };
  } catch {
    return { turns: new Set(), spans: new Set(), pausedUntil: 0 };
  }
}

// A few spans in flight at once: fast enough for a long turn, gentle on the plan's per-minute limit.
const IN_FLIGHT = 4;
// Hooks are stopped after 30 seconds, so sending stops in time to save what got through.
const TIME_BUDGET_MS = 20_000;

/** Sends every finished turn that has not been sent yet. Never throws. */
export async function run(input, config = loadConfig(), deps = {}) {
  const log = (...args) => config.debug && console.error("[uncoil-claude-code]", ...args);
  const made = madeWith(config);
  if (!made) return log("no UNCOIL_API_KEY; skipping");
  if (!input?.transcript_path) return log("hook input has no transcript_path; skipping");
  const file = stateFile(config, input.transcript_path);
  const contentFile = `${file}.content`;
  // Also while tracing is off, so this turn stays unsent once tracing is on again. Written at the start of a turn too,
  // because no Stop hook runs for a turn that fails or is interrupted.
  if (input.prompt_id) rememberContent(contentFile, input.prompt_id, made);
  if (input.hook_event_name === "UserPromptSubmit") return;

  let session;
  try {
    session = parseTranscript(readFileSync(input.transcript_path, "utf8"));
  } catch (error) {
    return log("cannot read transcript:", error.message);
  }

  // The Stop hook runs when Claude Code finishes answering, so the last turn is complete too.
  const last = session.turns.at(-1);
  if (last && (input.hook_event_name ?? "Stop") === "Stop") {
    last.done = true;
    // Older versions of Claude Code give no prompt_id.
    rememberContent(contentFile, last.id, made);
  }
  if (!config.enabled) return log("turned off");
  if (!config.apiKey) return log("no UNCOIL_API_KEY; skipping");

  const state = readState(file);
  const now = deps.now ?? Date.now;
  if (state.pausedUntil > now()) return log("Uncoil asked to wait after a rate limit; sending after the next turn");
  state.pausedUntil = 0;
  const deadline = now() + (deps.timeBudgetMs ?? TIME_BUDGET_MS);

  const contentFor = contentOf(contentFile, config.content);
  for (const turn of session.turns) {
    if (!turn.done || state.turns.has(turn.id)) continue;
    const content = contentFor(turn.id, turn.promptId);
    if (content === "off") continue;
    const spans = turnSpans(session, turn, { ...config, content });
    const queue = spans.filter((span) => !state.spans.has(span.spanId));
    let failed = false;
    const worker = async () => {
      while (queue.length && !state.pausedUntil && now() < deadline) {
        const span = queue.shift();
        const result = await postSpan(config, span, deps);
        if (result === "sent") state.spans.add(span.spanId);
        else if (result?.retryAfter) state.pausedUntil = now() + result.retryAfter * 1000;
        else failed = true;
      }
    };
    await Promise.all(Array.from({ length: IN_FLIGHT }, worker));
    if (spans.every((span) => state.spans.has(span.spanId))) {
      state.turns.add(turn.id);
      for (const span of spans) state.spans.delete(span.spanId);
    } else {
      log(`turn ${turn.id} was not fully accepted${failed ? "" : " yet"}; the rest is sent after the next turn`);
    }
    if (state.pausedUntil || now() >= deadline) break;
  }

  try {
    mkdirSync(config.stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ turns: [...state.turns], spans: [...state.spans], pausedUntil: state.pausedUntil }));
  } catch (error) {
    log("cannot save state:", error.message);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try {
    input = JSON.parse(raw);
  } catch {
    // no usable hook input
  }
  // Hooks name the folder the agent works in; settings and the repo name are read from there.
  await run(input, loadConfig({ cwd: typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd() })).catch(() => {});
}
