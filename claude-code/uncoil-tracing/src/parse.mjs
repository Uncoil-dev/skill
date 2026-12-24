// Turns a Claude Code session transcript (one JSON object per line) into a list of turns.
// A turn starts at a prompt the person typed and holds every model call and tool call until the next prompt.

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function ms(timestamp) {
  const value = Date.parse(timestamp);
  return Number.isNaN(value) ? undefined : value;
}

function isPrompt(line) {
  if (line.type !== "user" || line.isMeta || line.isCompactSummary || line.isSidechain) return false;
  const content = line.message?.content;
  if (typeof content === "string") return true;
  // Claude Code writes this line itself when a turn is interrupted. It belongs to that turn.
  if (textOf(content).startsWith("[Request interrupted by user")) return false;
  return Array.isArray(content) && content.length > 0 && !content.some((part) => part?.type === "tool_result");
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
  const turns = [];
  let turn;

  for (const line of lines) {
    sessionId ??= line.sessionId;
    if (line.isSidechain) continue;
    const at = ms(line.timestamp);

    if (isPrompt(line)) {
      turn = { id: line.uuid ?? `turn-${turns.length + 1}`, promptId: line.turnPromptId ?? line.promptId, startedAt: at, endedAt: at, prompt: textOf(line.message.content), answer: "", calls: [], tools: [], done: false };
      turns.push(turn);
      continue;
    }
    if (!turn) continue;
    if (at !== undefined) turn.endedAt = at;

    if (line.type === "assistant" && line.message) {
      const message = line.message;
      let call = turn.calls.find((c) => c.id === message.id);
      if (!call) {
        // The model call started when its input was ready: the end of the previous step.
        const previous = turn.calls.at(-1);
        const lastTool = turn.tools.at(-1);
        const startedAt = Math.max(previous?.endedAt ?? turn.startedAt ?? at ?? 0, lastTool?.endedAt ?? 0) || at;
        call = { id: message.id ?? `call-${turn.calls.length + 1}`, model: message.model, startedAt, endedAt: at, text: "", toolIds: [], inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
        turn.calls.push(call);
      }
      call.endedAt = at ?? call.endedAt;
      // Claude Code writes one line per content block and repeats the usage on each, so the last line wins.
      const usage = message.usage;
      if (usage) {
        call.cacheReadTokens = usage.cache_read_input_tokens ?? 0;
        call.cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
        // Input counts cached tokens too, the same way the Uncoil SDKs count Anthropic usage.
        call.inputTokens = (usage.input_tokens ?? 0) + call.cacheReadTokens + call.cacheWriteTokens;
        call.outputTokens = usage.output_tokens ?? 0;
      }
      if (message.stop_reason) call.stopReason = message.stop_reason;
      for (const part of message.content ?? []) {
        if (part?.type === "text" && part.text) {
          call.text = call.text ? `${call.text}\n${part.text}` : part.text;
          turn.answer = part.text;
        } else if (part?.type === "tool_use") {
          call.toolIds.push(part.id);
          turn.tools.push({ id: part.id, callId: call.id, name: part.name, input: part.input, startedAt: at, endedAt: at });
        }
      }
    } else if (line.type === "user" && Array.isArray(line.message?.content)) {
      for (const part of line.message.content) {
        if (part?.type !== "tool_result") continue;
        const tool = turn.tools.find((t) => t.id === part.tool_use_id);
        if (!tool) continue;
        tool.endedAt = at ?? tool.endedAt;
        tool.output = textOf(part.content) || (typeof part.content === "string" ? part.content : undefined);
        if (part.is_error) tool.error = true;
      }
    }
  }
  // A forked session copies older turns and can give them all the id of its first new prompt, so a shared id says nothing.
  const shared = turns.filter((t) => turns.some((other) => other !== t && other.promptId === t.promptId));
  for (const t of shared) t.promptId = undefined;
  // Every turn but the last is finished; the hook marks the last one when Claude Code stops.
  turns.forEach((t, index) => (t.done = index < turns.length - 1));
  return { sessionId, turns };
}
