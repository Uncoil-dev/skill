// Turns a Codex session transcript (one JSON object per line) into a list of turns.

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function tryJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function ms(timestamp) {
  const value = Date.parse(timestamp);
  return Number.isNaN(value) ? undefined : value;
}

const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);

/** One token reading. Codex counts tokens read from and written to the prompt cache inside `input_tokens`, so they are parts of it and never added to it. */
function readUsage(usage) {
  const input = count(usage.input_tokens);
  const cacheRead = Math.min(input, count(usage.cached_input_tokens));
  const cacheWrite = Math.min(input - cacheRead, count(usage.cache_write_input_tokens));
  return { input, cacheRead, cacheWrite, output: count(usage.output_tokens) };
}

// The lines Codex puts above a command's own output. Anchored to the start, so the output itself is never read as a result.
const HEADER = String.raw`^(?:Chunk ID: .*\n)?(?:Wall time: .*\n)?Process `;
const EXITED = new RegExp(`${HEADER}exited with code (-?\\d+)\\n|^Exit code: (-?\\d+)\\nWall time: `);
const RUNNING = new RegExp(`${HEADER}running with (session) ID (\\w+)\\n|^Script running with (cell) ID (\\w+)\\n`);

/** Why a step failed, or undefined. Only an exit code or one of Codex's own status words, because this is sent even when text is hidden. */
function failure(exitCode, status) {
  if (Number.isInteger(exitCode) && exitCode !== 0) return `exit code ${exitCode}`;
  return ["failed", "error", "declined"].includes(status) ? status : undefined;
}

/** The result of one command, file change or MCP call. Codex 0.150 and newer write `item_completed`, older versions one event per kind. */
function stepResult(p, at) {
  if (p.type === "item_completed") {
    const item = p.item ?? {};
    return { id: item.id, startedAt: p.started_at_ms ?? at, output: item.aggregated_output, error: failure(item.exit_code, item.status) };
  }
  const refused = p.result?.Err !== undefined || p.result?.Ok?.isError === true;
  return { id: p.call_id, startedAt: at, output: p.aggregated_output ?? p.stdout, error: failure(p.exit_code, p.status ?? (refused ? "failed" : undefined)) };
}

/** The step a result belongs to. Newer models run commands from an `exec` script, and those commands carry an id of their own, so the script that was running when they started is used. */
function stepOf(turn, { id, startedAt }) {
  return turn.tools.find((tool) => tool.callId === id) ?? (/^exec-/.test(id) ? turn.tools.findLast((tool) => tool.name === "exec" && tool.startedAt <= startedAt) : undefined);
}

/** `write_stdin` and `wait` report on a command or script that an earlier step left running. */
function startedBy(turn, tool) {
  const handle = tool.name === "write_stdin" ? `session ${tool.input?.session_id}` : tool.name === "wait" ? `cell ${tool.input?.cell_id}` : undefined;
  return (handle && turn.tools.find((other) => other.running === handle && other.name !== tool.name)) || tool;
}

export function parseTranscript(text) {
  const lines = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw));
    } catch {
      // A partly written last line is skipped and read on the next run.
    }
  }

  let sessionId;
  let provider;
  const turns = [];
  let turn;
  let model;
  let lastTotal = 0;

  for (const line of lines) {
    const p = line.payload ?? {};
    const at = ms(line.timestamp);
    if (line.type === "session_meta") {
      sessionId = p.id;
      provider = p.model_provider;
      continue;
    }
    if (line.type === "event_msg" && p.type === "task_started") {
      turn = { id: p.turn_id ?? `turn-${turns.length + 1}`, startedAt: at, endedAt: at, model, prompt: "", answer: "", tools: [], inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, done: false };
      turns.push(turn);
      continue;
    }
    // Codex names the model per turn, but older versions leave it out when they only compact the conversation.
    if (line.type === "turn_context" && p.model) model = p.model;
    if (!turn) continue;
    // Lines after the end mark, such as a command that was still running, do not make the turn longer.
    if (!turn.done) turn.endedAt = at ?? turn.endedAt;

    if (line.type === "turn_context") turn.model = model;
    else if (line.type === "event_msg") {
      if (p.type === "user_message" && !turn.prompt) turn.prompt = String(p.message ?? "");
      else if (p.type === "agent_message") turn.answer = String(p.message ?? turn.answer);
      else if (p.type === "item_completed" && p.item?.type === "UserMessage") {
        // Only what was typed: attached files, images and skills are other kinds of parts.
        if (Array.isArray(p.item.content)) turn.prompt ||= textOf(p.item.content.filter((part) => part?.type === "text"));
      } else if (p.type === "task_complete") {
        turn.done = true;
        turn.answer = String(p.last_agent_message || turn.answer);
      } else if (p.type === "turn_aborted") {
        // Stopped by the person or replaced by a new turn: over, and the tokens so far were used.
        (turns.find((t) => t.id === p.turn_id) ?? turn).done = true;
      }
      else if (p.type === "token_count" && p.info?.last_token_usage) {
        const total = p.info.total_token_usage?.total_tokens ?? 0;
        if (total === 0 || total !== lastTotal) {
          const usage = readUsage(p.info.last_token_usage);
          turn.inputTokens += usage.input;
          turn.outputTokens += usage.output;
          turn.cacheReadTokens += usage.cacheRead;
          turn.cacheWriteTokens += usage.cacheWrite;
        }
        lastTotal = total;
      } else if ((p.type === "item_completed" && p.item?.id) || (/_end$/.test(p.type ?? "") && p.call_id)) {
        const result = stepResult(p, at);
        // A command can end during a later turn than the one that started it.
        const tool = stepOf(turns.find((t) => t.id === p.turn_id) ?? turn, result);
        if (tool) {
          tool.error ??= result.error;
          if (tool.callId === result.id) {
            tool.endedAt = at;
            tool.output ??= result.output;
          }
        }
      }
    } else if (line.type === "response_item") {
      if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
        turn.tools.push({ callId: p.call_id, name: p.name ?? p.type, input: tryJson(p.arguments ?? p.input ?? p.action), startedAt: at, endedAt: at });
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        const tool = turn.tools.find((t) => t.callId === p.call_id);
        if (tool) {
          tool.output = typeof p.output === "string" ? p.output : JSON.stringify(p.output);
          tool.endedAt = Math.max(tool.endedAt ?? at, at);
          const head = textOf(p.output).slice(0, 300);
          const running = RUNNING.exec(head);
          if (running) tool.running = `${running[1] ?? running[3]} ${running[2] ?? running[4]}`;
          const exited = EXITED.exec(head);
          const failedScript = (tool.name === "exec" || tool.name === "wait") && head.startsWith("Script failed\n");
          // These two never ran, so Codex logs no result for them. The rest of the patch message is a file path and is left out.
          const refused = (tool.name === "apply_patch" && head.startsWith("apply_patch verification failed")) || [`unsupported call: ${tool.name}`, `unsupported custom tool call: ${tool.name}`].includes(head);
          startedBy(turn, tool).error ??= refused ? "failed" : exited ? failure(Number(exited[1] ?? exited[2])) : failedScript ? "script failed" : undefined;
        }
      } else if (p.type === "message" && p.role === "assistant") {
        turn.answer ||= textOf(p.content);
      }
    }
  }
  return { sessionId, provider, turns };
}
