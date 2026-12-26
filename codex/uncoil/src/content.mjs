// Remembers whether each turn was made with full text, with hidden text or while tracing was off, so changing a setting
// later never shows or sends more of an older turn that is still unsent. Codex and Claude Code use the same file;
// `scripts/validate.mjs` checks that the copies match.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The setting to remember for a turn made now. Without a key its text stays hidden, also once there is a key again. Someone
 * who never had a key gets no file, and a turn that nothing is known about is not sent.
 */
export function madeWith(config) {
  if (!config.enabled) return "off";
  if (config.apiKey) return config.content;
  return existsSync(config.stateDir) ? "redacted" : undefined;
}

/** Written when a turn starts and again when it ends. One short line each time: the turn's id and "full", "redacted" or "off", never any text. */
export function rememberContent(file, turnId, content) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${turnId} ${content}\n`);
  } catch {
    // an unknown turn is not sent
  }
}

export const STRICTEST = ["off", "redacted", "full"];

/** What is remembered per turn. When a setting changed during a turn, the strictest one counts. */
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
 * The setting to send a turn with, or "off" when it must not be sent. Takes every id the turn is known by. "full" only
 * when it is full now and was full all through the turn. A turn that nothing is remembered about may have been made while
 * tracing was off, so it is not sent.
 */
export function contentOf(file, now) {
  const known = readContent(file);
  return (...ids) => {
    const made = ids.map((id) => known.get(id)).filter(Boolean);
    if (!made.length) return "off";
    return STRICTEST.find((content) => content === now || made.includes(content));
  };
}
