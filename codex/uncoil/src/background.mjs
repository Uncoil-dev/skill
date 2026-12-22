// Runs next to Codex, started by the Stop hook. Codex writes a turn's end mark only after its Stop hooks return,
// and another Stop hook can still make the same turn go on, so the turn is sent once the mark is there.
import { closeSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { loadConfig } from "./config.mjs";
import { run, stateFile } from "./hook.mjs";

// How long to wait for the end mark, and after that for Uncoil to take everything.
const GIVE_UP_MS = 10 * 60_000;
// A send pass is shorter than this, so an older lock was left by a process that was stopped.
const STALE_LOCK_MS = 60_000;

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
  const deadline = Date.now() + giveUpMs;
  for (let wait = 50; Date.now() < deadline; wait = Math.min(1000, wait * 1.2)) {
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

/** Runs `work` while no other process sends the same session, so no step goes out twice. */
async function alone(lock, work) {
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      // Without a folder to write to there is no saved state to protect either.
      if (error.code !== "EEXIST") return work();
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true });
    } catch {
      // the other process just finished
    }
    await sleep(100);
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Sends the session once the turn ended, and tries again after a rate limit or a lost connection. */
export async function sendAfterTurn(job, config, { giveUpMs = GIVE_UP_MS, ...deps } = {}) {
  await waitForEnd(job, giveUpMs);
  try {
    mkdirSync(config.stateDir, { recursive: true });
  } catch {
    // sending works without saved state
  }
  const deadline = Date.now() + giveUpMs;
  for (;;) {
    const again = await alone(`${stateFile(config, job.transcript_path)}.lock`, () => run(job, config, deps));
    if (!again || again > deadline) return;
    await sleep(Math.max(0, again - Date.now()));
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const job = JSON.parse(process.argv[2]);
  await sendAfterTurn(job, loadConfig({ cwd: job.cwd })).catch(() => {});
}
