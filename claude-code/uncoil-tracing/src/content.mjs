// Remembers whether each turn was made with full or hidden text, so turning full text on later never shows an older turn
// that is still unsent. Codex and Claude Code use the same file; `scripts/validate.mjs` checks that the copies match.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/** Written when the turn's hook runs. One short line per turn: its id and "full" or "redacted", never any text. */
export function rememberContent(file, turnId, content) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${turnId} ${content}\n`);
  } catch {
    // an unknown turn stays hidden
  }
}

/**
 * The setting to send a turn with: "full" only when it is full now and was full when the turn was made. A turn without a
 * hook of its own, such as an interrupted one, counts as full only between two full ones.
 */
export function contentOf(file, turnIds, now) {
  const known = new Map();
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const [turnId, content] = line.split(" ");
      if (content && known.get(turnId) !== "redacted") known.set(turnId, content);
    }
  } catch {
    // nothing remembered: every turn stays hidden
  }
  const near = (ids) => known.get(ids.find((turnId) => known.has(turnId)));
  return (turnId) => {
    if (now !== "full") return "redacted";
    const at = turnIds.indexOf(turnId);
    const made = known.get(turnId) ?? (near(turnIds.slice(0, at).reverse()) === "full" ? near(turnIds.slice(at + 1)) : undefined);
    return made === "full" ? "full" : "redacted";
  };
}
