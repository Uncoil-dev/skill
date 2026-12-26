import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { STRICTEST, contentOf, madeWith, readContent, rememberContent } from "./content.mjs";
import { parseTranscript, readAgents } from "./parse.mjs";
import { agentCallSpans, agentToolSpans, id, postSpan, turnSpans } from "./send.mjs";

function stateFile(config, transcriptPath) {
  return join(config.stateDir, `${id(transcriptPath)}.json`);
}

/** Finished turns and subagent calls, spans already accepted from unfinished ones, spans that got no answer, and when a rate limit ends. */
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
// Hooks are stopped after 30 seconds, so sending stops in time to save what got through.
const TIME_BUDGET_MS = 20_000;
// After Uncoil could not be reached, turns are left for later this long instead of making the person wait each time.
const DOWN_PAUSE_MS = 60_000;

// In the terminal, Claude Code writes its last reply to the session about a tenth of a second after it starts the Stop hook.
const WRITE_WAIT_MS = 2_000;
// Without a reply in the hook input there may be none to wait for: an older version, an empty reply, or a turn that ended on a tool.
const UNNAMED_WAIT_MS = 300;

const words = (text) => text.replace(/\s+/g, " ").trim();

/** Whether the call's text is the end of the reply that the hook input names. */
function isNamed(call, reply) {
  const [named, written] = [words(reply), words(call.text)];
  return written !== "" && (named.endsWith(written) || written.endsWith(named));
}

/** Whether the turn's last reply is in the session file. Newer Claude Code versions name the reply's text in the hook input. */
function hasLastReply(turn, reply) {
  const call = turn?.calls.at(-1);
  if (!call || turn.waiting) return false;
  if (call.stopReason && call.stopReason !== "tool_use") return true;
  return call.toolIds.length === 0 && (!reply || isNamed(call, reply));
}

/** Work that Claude was sent back to, by another Stop hook or by background work, with no reply written yet. */
const notStarted = (turn) => Boolean(turn.follows) && turn.calls.length === 0;

/**
 * The turn this Stop hook runs for. It is the last one, unless Claude was already sent on to work that starts only once
 * every Stop hook has ended. Then it is the turn before, if no hook ran for that one yet and it holds the named reply.
 */
function stoppedTurn(turns, handled, reply) {
  const last = turns.at(-1);
  if (!last || !notStarted(last)) return last;
  const before = turns.findLast((turn) => !notStarted(turn));
  const call = before?.calls.at(-1);
  return call && !handled.has(before.id) && (!reply || isNamed(call, reply)) ? before : last;
}

/**
 * The setting to send a turn with, or a subagent's step when `item` is given: the strictest of its own turn and the turn
 * that started its run. Background work can end under another setting than it began with, and its notice repeats the result.
 * So for those, and for a reply that goes on after a notice, the turns made meanwhile count too. For a step the notice that
 * came after it counts as well.
 */
function turnContent(turns, file, now) {
  const known = readContent(file);
  const contentFor = contentOf(file, now);
  const own = (turn) => contentFor(turn.id, turn.promptId);
  return (turn, item) => {
    const starter = turn.follows ?? turn;
    const counted = [own(starter), own(turn)];
    if (turn.notice === "unmatched") {
      // Which turn started the work is not known, so its text stays hidden. Nothing is sent when tracing was or may have been off before.
      counted.push("redacted", ...turns.slice(0, turns.indexOf(turn)).map(own));
    }
    if (item || turn.notice) {
      const end = item ? ((item.call ?? item.tool).endedAt ?? Infinity) : turn.startedAt;
      for (const other of turns.slice(turns.indexOf(starter) + 1)) {
        const meanwhile = (other.startedAt ?? 0) <= end || (item && other.notice && other.follows === starter);
        if (meanwhile && (known.has(other.id) || known.has(other.promptId))) counted.push(own(other));
      }
    }
    return STRICTEST.find((content) => counted.includes(content));
  };
}

/** Sends every finished turn that has not been sent yet. Never throws. */
export async function run(input, config = loadConfig(), deps = {}) {
  const log = (...args) => config.debug && console.error("[uncoil-claude-code]", ...args);
  if (!input?.transcript_path) return log("hook input has no transcript_path; skipping");

  const made = madeWith(config);
  if (!made) return log("no UNCOIL_API_KEY; skipping");
  const file = stateFile(config, input.transcript_path);
  const contentFile = `${file}.content`;
  // Also while tracing is off, so this turn stays unsent once tracing is on again. Written at the start of a turn too,
  // because no Stop hook runs for a turn that fails or is interrupted.
  if (input.prompt_id) rememberContent(contentFile, input.prompt_id, made);
  if (input.hook_event_name === "UserPromptSubmit") return;

  const sends = Boolean(config.enabled && config.apiKey);

  const now = deps.now ?? Date.now;
  const stopped = (input.hook_event_name ?? "Stop") === "Stop";
  const reply = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  const deadline = now() + (deps.timeBudgetMs ?? TIME_BUDGET_MS);
  let session;
  let answered;
  try {
    const read = () => parseTranscript(readFileSync(input.transcript_path, "utf8"), readAgents(input.transcript_path));
    const size = () => statSync(input.transcript_path).size;
    let readSize = size();
    session = read();
    answered = stoppedTurn(session.turns, readContent(contentFile), reply)?.id;
    const isWritten = () => session.turns.some((turn, index) => (turn.id === answered || index === session.turns.length - 1) && hasLastReply(turn, reply));
    const waitUntil = now() + (deps.writeWaitMs ?? (reply ? WRITE_WAIT_MS : UNNAMED_WAIT_MS));
    while (stopped && sends && answered && !isWritten() && now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (size() === readSize) continue;
      readSize = size();
      session = read();
    }
  } catch (error) {
    return log("cannot read transcript:", error.message);
  }

  // The Stop hook runs when Claude Code finishes answering, so the last turn is complete too. When its last reply never
  // showed up, the turn waits for a later one, because a turn is sent only once.
  const last = session.turns.at(-1);
  if (last && stopped) last.done = !notStarted(last) && (!reply || hasLastReply(last, reply));

  // Work that has not started gets its setting from its own hook.
  if (last && stopped) for (const turnId of new Set(notStarted(last) ? [answered] : [answered, last.id])) rememberContent(contentFile, turnId, made);
  if (!sends) return log(config.enabled ? "no UNCOIL_API_KEY; skipping" : "turned off");
  const state = readState(file);
  if (state.pausedUntil > now()) return log("waiting after a rate limit or a lost connection; sending after a later turn");
  state.pausedUntil = 0;

  const content = turnContent(session.turns, contentFile, config.content);
  const ready = (item) => item.complete && item.turn.done;
  const pending = [
    ...session.turns.filter((turn) => turn.done).map((turn) => ({ id: turn.id, content: content(turn), spans: (settings) => turnSpans(session, turn, settings) })),
    ...session.agentCalls.filter(ready).map((item) => ({ id: item.id, content: content(item.turn, item), spans: (settings) => agentCallSpans(session, item, settings) })),
    ...session.agentTools.filter(ready).map((item) => ({ id: item.id, content: content(item.turn, item), spans: (settings) => agentToolSpans(session, item, settings) })),
  ]
    .filter((item) => !state.turns.has(item.id) && item.content !== "off")
    .map((item) => ({ id: item.id, spans: item.spans({ ...config, content: item.content }) }));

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
