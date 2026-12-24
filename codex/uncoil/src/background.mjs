// Runs next to Codex, started by the Stop hook. Codex writes a turn's end mark only after its Stop hooks return,
// and another Stop hook can still make the same turn go on, so the turn is sent once the mark is there.
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { run, stateFile } from "./hook.mjs";

// How long to wait for the end mark, and after that for Uncoil to take everything.
const GIVE_UP_MS = 10 * 60_000;
// Without a new line in the transcript for this long, Codex was most likely stopped before it could write the end mark.
const QUIET_MS = 2 * 60_000;
// The process that holds a lock changes it every second.
const STALE_LOCK_MS = 30_000;

const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));

/** Reads the whole lines added to a file since `from`. */
function readNew(path, from) {
  const file = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(Math.max(0, fstatSync(file).size - from));
    const added = bytes.subarray(0, readSync(file, bytes, 0, bytes.length, from));
    const end = added.lastIndexOf("\n") + 1;
    return { lines: added.subarray(0, end).toString("utf8").split("\n"), next: from + end };
  } finally {
    closeSync(file);
  }
}

function endsTurn(line, turnId) {
  if (!line.includes('"task_complete"') && !line.includes('"turn_aborted"')) return false;
  try {
    const { type, payload } = JSON.parse(line);
    return type === "event_msg" && ["task_complete", "turn_aborted"].includes(payload?.type) && (!turnId || !payload.turn_id || payload.turn_id === turnId);
  } catch {
    return false;
  }
}

/** Waits until the transcript says the turn ended, or gives up. `from` is its size when the hook ran, so only new lines are read. */
export async function waitForEnd({ transcript_path: path, turn_id: turnId, from = 0 }, giveUpMs = GIVE_UP_MS, quietMs = QUIET_MS) {
  const deadline = performance.now() + giveUpMs;
  let quietSince = performance.now();
  for (let wait = 50; performance.now() < Math.min(deadline, quietSince + quietMs); wait = Math.min(1000, wait * 1.2)) {
    try {
      const { lines, next } = readNew(path, from);
      if (lines.some((line) => endsTurn(line, turnId))) return true;
      if (next !== from) quietSince = performance.now();
      from = next;
    } catch {
      return false;
    }
    await sleep(wait);
  }
  return false;
}

const read = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * Says whether this process is the newest one of its session. The newest writes when its hook ran (the size of the
 * transcript then) and a random id to a note. The others see a later one there and stop, so what is still unsent goes out
 * with the newest settings.
 */
function claim(note, path, from) {
  const mine = [from, randomUUID()];
  const later = ([size, name]) => size > mine[0] || (size === mine[0] && name > mine[1]);
  return () => {
    const [size, name = ""] = (read(note) ?? "").split(" ");
    if (name === mine[1]) return true;
    try {
      // A note from beyond the end of the file is about an earlier, longer version of it.
      if (Number(size) <= statSync(path).size && later([Number(size), name])) return false;
      writeFileSync(note, mine.join(" "));
    } catch {
      // written at the next look
    }
    return true;
  };
}

/**
 * Takes the lock of a session, so one process at a time sends it and no step goes out twice. The holder keeps changing
 * the file. A lock that stays the same was left by a process that was stopped, whatever its date says, and is replaced.
 * Returns undefined when `newest()` ends the wait, or when the lock can be neither taken nor replaced.
 */
async function takeLock(path, newest, { staleMs, beatMs }) {
  const token = randomUUID();
  const deadline = performance.now() + 2 * staleMs;
  let last;
  let since;
  while (newest() && performance.now() < deadline) {
    try {
      writeFileSync(path, token, { flag: "wx" });
      let beats = 0;
      const mine = () => {
        try {
          return readFileSync(path, "utf8").startsWith(token);
        } catch (error) {
          // Another program, such as a virus scanner, can keep a file from being read for a moment.
          return error.code !== "ENOENT";
        }
      };
      const timer = setInterval(() => {
        try {
          if (mine()) writeFileSync(path, `${token} ${++beats}`);
        } catch {
          // tried again at the next beat
        }
      }, beatMs);
      return {
        mine,
        async release() {
          clearInterval(timer);
          // Left behind after the last try, it is replaced later, because it no longer changes.
          for (let tries = 0; tries < 5 && mine(); tries++) {
            try {
              rmSync(path, { force: true });
            } catch {
              await sleep(50);
            }
          }
        },
      };
    } catch (error) {
      // Windows answers with one of the last three while the old file is still being deleted.
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(error.code)) return undefined;
    }
    const now = read(path);
    if (since === undefined || now !== last) {
      last = now;
      since = performance.now();
    } else if (now !== undefined && performance.now() - since > staleMs) {
      try {
        rmSync(path, { force: true });
      } catch {
        // cannot be removed; the deadline ends this
      }
      since = undefined;
    }
    await sleep(100);
  }
  return undefined;
}

/**
 * Sends the session up to this turn once the turn ended, and tries again after a rate limit or a lost connection. One
 * process per session does that: the newest takes over what an older one could not send yet. `load` gives the settings and
 * is called before every try, so a changed settings file counts at once.
 */
export async function sendAfterTurn(job, load, { giveUpMs = GIVE_UP_MS, quietMs = QUIET_MS, staleMs = STALE_LOCK_MS, beatMs = 1000, ...deps } = {}) {
  let from = job.from;
  try {
    from ??= statSync(job.transcript_path).size;
  } catch {
    return;
  }
  await waitForEnd(job, giveUpMs, quietMs);
  const { stateDir } = load();
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    // sending works without saved state
  }
  const file = stateFile({ stateDir }, job.transcript_path);
  const newest = claim(`${file}.note`, job.transcript_path, from);
  let deadline;
  while (newest()) {
    const lock = await takeLock(`${file}.lock`, newest, { staleMs, beatMs });
    if (!lock) {
      // Without a lock there is one try, because several processes could be here.
      if (newest()) await run(job, load(), { ...deps, goOn: newest });
      return;
    }
    const goOn = () => newest() && lock.mine();
    deadline ??= performance.now() + giveUpMs;
    try {
      while (goOn()) {
        const again = await run(job, load(), { ...deps, goOn });
        if (!goOn()) break;
        const until = again ? performance.now() + Math.max(0, again - Date.now()) : Infinity;
        if (until > deadline) return;
        while (performance.now() < until && goOn()) await sleep(Math.min(500, Math.max(0, until - performance.now())));
      }
    } finally {
      await lock.release();
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const job = JSON.parse(process.argv[2]);
  await sendAfterTurn(job, () => loadConfig({ cwd: job.cwd })).catch(() => {});
  // Whatever is still open, this process never outlives its work.
  process.exit();
}
