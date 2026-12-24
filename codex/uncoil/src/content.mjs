// Remembers whether each turn was made with full text, with hidden text or while tracing was off, so changing a setting
// later never shows or sends more of an older turn that is still unsent. Codex and Claude Code use the same file;
// `scripts/validate.mjs` checks that the copies match.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The setting to remember for a turn made now. Without a key its text stays hidden, also once there is a key again. Someone
 * who never had a key gets no file, and a turn that nothing is known about stays hidden too.
 */
export function madeWith(config) {
  if (!config.enabled) return "off";
  if (config.apiKey) return config.content;
  return existsSync(config.stateDir) ? "redacted" : undefined;
}

/** Written when the turn's hook runs. One short line per turn: its id and "full", "redacted" or "off", never any text. */
export function rememberContent(file, turnId, content) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${turnId} ${content}\n`);
  } catch {
    // an unknown turn stays hidden
  }
}

const STRICTEST = ["off", "redacted", "full"];

/** What is remembered per turn. A turn whose hook ran more than once keeps the strictest setting. */
export function readContent(file) {
  const known = new Map();
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const [turnId, content] = line.split(" ");
      if (STRICTEST.includes(content) && !(STRICTEST.indexOf(known.get(turnId) ?? "full") < STRICTEST.indexOf(content))) known.set(turnId, content);
    }
  } catch {
    // nothing remembered
  }
  return known;
}

/**
 * The setting to send a turn with, or "off" when it must not be sent. "full" only when it is full now and was full when
 * the turn was made. For a turn without a hook of its own, such as an interrupted one, nobody knows the setting, so its
 * text stays hidden, and next to a turn that was off it is not sent.
 */
export function contentOf(file, turnIds, now) {
  const known = readContent(file);
  const near = (ids) => known.get(ids.find((turnId) => known.has(turnId)));
  return (turnId) => {
    const at = turnIds.indexOf(turnId);
    const made = known.has(turnId) ? [known.get(turnId)] : [near(turnIds.slice(0, at).reverse()), near(turnIds.slice(at + 1))];
    if (made.includes("off")) return "off";
    return now === "full" && known.get(turnId) === "full" ? "full" : "redacted";
  };
}
