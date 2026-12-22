// Runs next to Codex, started by the Stop hook. Codex writes a turn's end mark only after its Stop hooks return,
// and another Stop hook can still make the same turn go on, so the turn is sent once the mark is there.
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { run, stateFile } from "./hook.mjs";

// How long to wait for the end mark, and after that for Uncoil to take everything.
const GIVE_UP_MS = 10 * 60_000;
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

/** Waits until the transcript says the turn ended. `from` is its size when the hook ran, so only new lines are read. */
export async function waitForEnd({ transcript_path: path, turn_id: turnId, from = 0 }, giveUpMs = GIVE_UP_MS) {
  const deadline = performance.now() + giveUpMs;
  for (let wait = 50; performance.now() < deadline; wait = Math.min(1000, wait * 1.2)) {
    try {
      const { lines, next } = readNew(path, from);
      if (lines.some((line) => endsTurn(line, turnId))) return true;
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
 * Takes the lock of a session, so one process at a time sends it and no step goes out twice. The holder keeps changing
 * the file. Returns "busy" when `leave()` left a note and another holder was then seen at work. A lock that
 * stays the same was left by a process that was stopped, whatever its date says, and is replaced.
 * Returns undefined when the lock can be neither taken nor replaced.
 */
async function takeLock(path, leave, { staleMs, beatMs }) {
  const token = randomUUID();
  const deadline = performance.now() + 2 * staleMs;
  let noted = false;
  let last;
  let since;
  while (performance.now() < deadline) {
    try {
      writeFileSync(path, token, { flag: "wx" });
      let beats = 0;
      const mine = () => read(path)?.startsWith(token) ?? false;
      const timer = setInterval(() => {
        try {
          if (mine()) writeFileSync(path, `${token} ${++beats}`);
        } catch {
          // tried again at the next beat
        }
      }, beatMs);
      return {
        mine,
        release() {
          clearInterval(timer);
          try {
            if (mine()) rmSync(path, { force: true });
          } catch {
            // replaced later, because it no longer changes
          }
        },
      };
    } catch (error) {
      // Windows answers with one of the last three while the old file is still being deleted.
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(error.code)) return undefined;
    }
    // The note comes first: a holder that changes the lock after it will still read it.
    const first = !noted && (noted = leave());
    const now = read(path);
    if (first || since === undefined || now !== last) {
      if (noted && !first && since !== undefined && now !== undefined && last !== undefined) return "busy";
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
 * Sends the session once the turn ended, and tries again after a rate limit or a lost connection. One process per session
 * does that: a newer one leaves a note and stops, and the one at work then sends that turn too, with the full time to try.
 */
export async function sendAfterTurn(job, config, { giveUpMs = GIVE_UP_MS, staleMs = STALE_LOCK_MS, beatMs = 1000, ...deps } = {}) {
  await waitForEnd(job, giveUpMs);
  try {
    mkdirSync(config.stateDir, { recursive: true });
  } catch {
    // sending works without saved state
  }
  const file = stateFile(config, job.transcript_path);
  const note = `${file}.note`;
  const leave = () => {
    try {
      writeFileSync(note, randomUUID());
      return true;
    } catch {
      return false;
    }
  };
  for (;;) {
    const lock = await takeLock(`${file}.lock`, leave, { staleMs, beatMs });
    if (lock === "busy") return;
    // Without a lock there is one try, because several processes could be here.
    if (!lock) return void (await run(job, config, deps));
    let seen;
    let deadline;
    try {
      do {
        const latest = read(note);
        if (deadline === undefined || latest !== seen) deadline = performance.now() + giveUpMs;
        seen = latest;
        const again = await run(job, config, deps);
        const wait = again ? Math.max(0, again - Date.now()) : Infinity;
        if (performance.now() + wait > deadline) break;
        await sleep(wait);
      } while (lock.mine());
    } finally {
      lock.release();
    }
    // A turn left here after the last read would have nobody else to send it.
    if (read(note) === seen) return;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const job = JSON.parse(process.argv[2]);
  await sendAfterTurn(job, loadConfig({ cwd: job.cwd })).catch(() => {});
}
