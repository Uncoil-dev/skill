import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { contentOf, madeWith, rememberContent } from "./content.mjs";
import { parseTranscript } from "./parse.mjs";
import { id, postSpan, turnSpans } from "./send.mjs";

export function stateFile(config, transcriptPath) {
  return join(config.stateDir, `${id(transcriptPath)}.json`);
}

const contentFile = (config, transcriptPath) => `${stateFile(config, transcriptPath)}.content`;

/** Finished turns, spans already accepted from unfinished ones, spans that got no answer, and when a rate limit ends. */
function readState(file) {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    // Older versions saved only the list of finished turns.
    if (Array.isArray(raw)) return { turns: new Set(raw), spans: new Set(), missed: new Set(), pausedUntil: 0 };
    return { turns: new Set(raw.turns ?? []), spans: new Set(raw.spans ?? []), missed: new Set(raw.missed ?? []), pausedUntil: Number(raw.pausedUntil) || 0 };
  } catch {
    return { turns: new Set(), spans: new Set(), missed: new Set(), pausedUntil: 0 };
  }
}

// A few spans in flight at once: fast enough for a long turn, gentle on the plan's per-minute limit.
const IN_FLIGHT = 4;
// One pass stops after this long and saves what got through.
const TIME_BUDGET_MS = 20_000;
// After Uncoil could not be reached, nothing is tried again for this long.
const DOWN_PAUSE_MS = 60_000;

/** Sends every finished turn up to the one in `input` that has not been sent yet; later ones may have other settings. `deps.goOn` can end it early. Returns when to try again if Uncoil or the time budget stopped it early. Never throws. */
export async function run(input, config = loadConfig(), deps = {}) {
  const log = (...args) => config.debug && console.error("[uncoil-codex]", ...args);
  if (!config.enabled) return log("turned off");
  if (!config.apiKey) return log("no UNCOIL_API_KEY; skipping");
  if (!input?.transcript_path) return log("hook input has no transcript_path; skipping");

  let session;
  try {
    session = parseTranscript(readFileSync(input.transcript_path, "utf8"));
  } catch (error) {
    return log("cannot read transcript:", error.message);
  }

  const file = stateFile(config, input.transcript_path);
  const state = readState(file);
  const now = deps.now ?? Date.now;
  if (state.pausedUntil > now()) {
    log("waiting after a rate limit or a lost connection");
    return state.pausedUntil;
  }
  state.pausedUntil = 0;
  const goOn = deps.goOn ?? (() => true);
  const deadline = now() + (deps.timeBudgetMs ?? TIME_BUDGET_MS);

  const last = session.turns.findIndex((turn) => turn.id === input.turn_id);
  const turns = last < 0 ? session.turns : session.turns.slice(0, last + 1);
  const content = contentOf(contentFile(config, input.transcript_path), config.content);
  const pending = turns.filter((turn) => turn.done && content(turn.id) !== "off" && !state.turns.has(turn.id)).map((turn) => ({ id: turn.id, spans: turnSpans(session, turn, { ...config, content: content(turn.id) }) }));
  const queue = pending.flatMap((item) => item.spans).filter((span) => !state.spans.has(span.spanId));
  // Spans that got no answer before go last, so a few that Uncoil cannot store never hold up the rest.
  queue.sort((a, b) => state.missed.has(a.spanId) - state.missed.has(b.spanId));
  let reached = false;
  // A worker stops at a span that got no usable answer. One bad span leaves the others sending, a server that is down stops all.
  let misses = 0;
  const worker = async () => {
    while (queue.length && !state.pausedUntil && misses < IN_FLIGHT && now() < deadline && goOn()) {
      const span = queue.shift();
      const result = await postSpan(config, span, deps);
      if (result === "sent") {
        state.spans.add(span.spanId);
        state.missed.delete(span.spanId);
        reached = true;
      } else if (result === "timeout") {
        state.missed.add(span.spanId);
        misses = IN_FLIGHT;
      } else if (result === "unreachable") {
        state.missed.add(span.spanId);
        misses++;
        return;
      } else if (result?.retryAfter) state.pausedUntil = now() + result.retryAfter * 1000;
    }
  };
  await Promise.all(Array.from({ length: IN_FLIGHT }, worker));
  if (misses >= IN_FLIGHT || (misses && !reached)) state.pausedUntil ||= now() + DOWN_PAUSE_MS;

  for (const item of pending) {
    if (item.spans.every((span) => state.spans.has(span.spanId))) {
      state.turns.add(item.id);
      for (const span of item.spans) state.spans.delete(span.spanId);
    } else {
      log(`turn ${item.id} was not fully accepted yet; the rest is sent later`);
    }
  }

  try {
    mkdirSync(config.stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ turns: [...state.turns], spans: [...state.spans], missed: [...state.missed], pausedUntil: state.pausedUntil }));
  } catch (error) {
    // Without saved state a second try would send everything again.
    return log("cannot save state:", error.message);
  }
  if (state.pausedUntil) return state.pausedUntil;
  if (queue.length && now() >= deadline) return now();
}

/** Starts background.mjs, which outlives this hook and sends the turn once Codex has ended it. Resolves to false when it cannot start. */
async function sendInBackground(input, cwd, config) {
  let from = 0;
  let debugLog;
  try {
    from = statSync(input.transcript_path).size;
    if (config.debug) {
      mkdirSync(config.stateDir, { recursive: true });
      debugLog = openSync(join(config.stateDir, "debug.log"), "a");
    }
  } catch {
    // background.mjs reads the file from the start, or runs without a log
  }
  const job = JSON.stringify({ transcript_path: input.transcript_path, turn_id: input.turn_id, cwd, from });
  // Started from the home folder, so it never keeps the project folder in use.
  const child = spawn(process.execPath, [fileURLToPath(new URL("./background.mjs", import.meta.url)), job], { cwd: homedir(), detached: true, windowsHide: true, stdio: ["ignore", "ignore", debugLog ?? "ignore"] });
  return new Promise((resolve) => {
    child.once("spawn", () => resolve(true)).once("error", () => resolve(false));
    child.unref();
    if (debugLog !== undefined) closeSync(debugLog);
  });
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
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const config = loadConfig({ cwd });
  const sends = config.enabled && config.apiKey && input.transcript_path;
  const made = madeWith(config);
  if (made && input.transcript_path && input.turn_id) rememberContent(contentFile(config, input.transcript_path), input.turn_id, made);
  // Only the setting is written down at the start of a turn. No Stop hook runs for a turn that fails or is interrupted.
  if (input.hook_event_name === "UserPromptSubmit") process.exit();
  if (!sends || !(await sendInBackground(input, cwd, config).catch(() => false))) await run(input, config).catch(() => {});
}
