import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.mjs";
import { parseTranscript, readAgents } from "./parse.mjs";
import { agentCallSpans, agentToolSpans, id, postSpan, turnSpans } from "./send.mjs";

function stateFile(config, transcriptPath) {
  return join(config.stateDir, `${id(transcriptPath)}.json`);
}

<<<<<<< HEAD
/** Finished turns and subagent calls, spans already accepted from unfinished ones, and when a rate limit ends. */
=======
/** The files Claude Code writes next to a session for its subagents, including nested ones. */
function readAgents(transcriptPath) {
  const agents = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // no subagents
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/^agent-.+\.jsonl$/.test(entry.name)) {
        try {
          const agent = { id: basename(entry.name, ".jsonl").slice("agent-".length), text: readFileSync(path, "utf8") };
          try {
            agent.meta = JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8"));
          } catch {
            // older versions have no details file
          }
          agents.push(agent);
        } catch {
          // an unreadable file is tried again after the next turn
        }
      }
    }
  };
  walk(join(transcriptPath.replace(/\.jsonl$/, ""), "subagents"));
  return agents;
}

/** Finished turns and subagent calls, spans already accepted from unfinished ones, spans that got no answer, and when a rate limit ends. */
>>>>>>> claude/project-thread-wbpzf3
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

/** Of these turns, the ones any earlier session sent. A forked session starts with a copy of the first one's history. */
function sentElsewhere(stateDir, ids) {
  const sent = new Set();
  try {
    for (const name of readdirSync(stateDir)) {
      if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
      const { turns } = readState(join(stateDir, name));
      for (const turnId of ids) if (turns.has(turnId)) sent.add(turnId);
    }
  } catch {
    // nothing sent from this machine yet
  }
  return sent;
}

// A few spans in flight at once: fast enough for a long turn, gentle on the plan's per-minute limit.
const IN_FLIGHT = 4;
// Hooks are stopped after 30 seconds, so sending stops in time to save what got through.
const TIME_BUDGET_MS = 20_000;
// After Uncoil could not be reached, turns are left for later this long instead of making the person wait each time.
const DOWN_PAUSE_MS = 60_000;

/** Sends every finished turn that has not been sent yet. Never throws. */
export async function run(input, config = loadConfig(), deps = {}) {
  const log = (...args) => config.debug && console.error("[uncoil-claude-code]", ...args);
  if (!config.enabled) return log("turned off");
  if (!config.apiKey) return log("no UNCOIL_API_KEY; skipping");
  if (!input?.transcript_path) return log("hook input has no transcript_path; skipping");

  let session;
  try {
    session = parseTranscript(readFileSync(input.transcript_path, "utf8"), readAgents(input.transcript_path));
  } catch (error) {
    return log("cannot read transcript:", error.message);
  }

  // The Stop hook runs when Claude Code finishes answering, so the last turn is complete too.
  const last = session.turns.at(-1);
  if (last && (input.hook_event_name ?? "Stop") === "Stop") last.done = true;

  const file = stateFile(config, input.transcript_path);
  const state = readState(file);
  if (!existsSync(file)) state.turns = sentElsewhere(config.stateDir, session.turns.map((turn) => turn.id));
  const now = deps.now ?? Date.now;
  if (state.pausedUntil > now()) return log("waiting after a rate limit or a lost connection; sending after a later turn");
  state.pausedUntil = 0;
  const deadline = now() + (deps.timeBudgetMs ?? TIME_BUDGET_MS);

  const pending = [
    ...session.turns.filter((turn) => turn.done).map((turn) => ({ id: turn.id, spans: () => turnSpans(session, turn, config) })),
    ...session.agentCalls.filter((item) => item.complete && item.turn.done).map((item) => ({ id: item.id, spans: () => agentCallSpans(session, item, config) })),
    ...session.agentTools.filter((item) => item.complete && item.turn.done).map((item) => ({ id: item.id, spans: () => agentToolSpans(session, item, config) })),
  ]
    .filter((item) => !state.turns.has(item.id))
    .map((item) => ({ id: item.id, spans: item.spans() }));

  const queue = pending.flatMap((item) => item.spans).filter((span) => !state.spans.has(span.spanId));
  // Spans that got no answer before go last, so a few that Uncoil cannot store never hold up the rest.
  queue.sort((a, b) => state.missed.has(a.spanId) - state.missed.has(b.spanId));
  let reached = false;
  // A worker stops at a span that got no usable answer. One bad span leaves the others sending, a server that is down stops all.
  let misses = 0;
  const worker = async () => {
    while (queue.length && !state.pausedUntil && misses < IN_FLIGHT && now() < deadline) {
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
      log(`${item.id} was not fully accepted yet; the rest is sent after the next turn`);
    }
  }

  try {
    mkdirSync(config.stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ turns: [...state.turns], spans: [...state.spans], missed: [...state.missed], pausedUntil: state.pausedUntil }));
  } catch (error) {
    log("cannot save state:", error.message);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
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
