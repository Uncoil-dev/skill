---
name: debug-failed-run
description: >-
  Look up a failed agent run through the Uncoil trace server, read the first failing step and propose a fix. Use when the user says a run failed, asks what went wrong in a recent run, or wants the agent's latest errors looked at from the editor.
---

# Debug a failed run

This skill uses the `uncoil-traces` MCP server (tools `find_failed_runs`, `list_runs`, `get_run`, `get_span`, `check_fix`). It only sees the project that the API key belongs to. Its tools read runs, and `save_ai_check_grade` saves a grade on a run.

## 0. Check the connection

The server uses the Uncoil project key from this plugin's settings. If the tools are missing or return 401, tell the user to open `/plugin` in Claude Code, choose this plugin, configure its Uncoil project key and start a new session. Until then, work from the terminal in the folder with `.env.local`, with the SDK the project has installed: `node_modules/.bin/uncoil runs --failed` (Python: `uncoil runs --failed`) finds the run and `node_modules/.bin/uncoil report <run id>` (Python: `uncoil report <run id>`) shows its failing step and error. Never ask for the key in chat, never write it into a file or config.

## 1. Find the run

- User gave a run id: go to step 2.
- Otherwise call `find_failed_runs` (last 24 hours, newest first). If it is empty, call `list_runs` with `status: "failed"`, then tell the user no recent failure exists rather than guessing.
- If several runs fail with the same error, pick the newest and mention the count.

## 2. Read the run

Call `get_run` with the run id. It returns totals, the first error, up to five failing steps, and the run's steps in start order with an id each. `FAILED` marks where an error started. Work from the first failing step: later errors are usually fallout from it. A long run shows the failures and the steps around them; `fromStep` reads the others.

Then call `get_span` with the run id and a step id to read what went in and came out. Start with the failing step, then the steps that gave it its input: a wrong or empty value there is often the real cause. Those are usually listed just before it. Steps that started in the same millisecond can be swapped, so look just after it too. Text is redacted and cut (300 characters in `get_run`, 8 KB a side in `get_span`), so do not claim details that are not shown.

## 3. Find the cause in the code

Search the project for the tool, model call or function named in the failing step and read it. Decide which it is:

| Error looks like | Likely cause |
| --- | --- |
| Timeout, 429, 5xx | Provider or network; add retry or backoff |
| Validation or bad arguments | The model called a tool with the wrong input; fix the schema or prompt |
| Exception in own code | Ordinary bug; fix it |
| Empty or wrong output, no error | An earlier step returned something empty or wrong; follow it back with `get_span` |

## 4. Propose the fix

Give the run id, the failing step, the cause and one concrete change. Make the change only if the user asked for it. Say what the run had already done, such as messages sent or refunds made, before anyone runs it again. If the run cannot be explained from what the server returned, say so and point to the run in the Uncoil dashboard.

## 5. Check the fix

Once the fix is live, offer to save a note on it: `node_modules/.bin/uncoil fix <run id> "what changed"` (Python: `uncoil fix <run id> "what changed"`). After new runs have come in, call `check_fix` with the run id. It compares the runs before and after the note. Without the trace tools, list the new failures with `node_modules/.bin/uncoil runs --failed --since 24h` (Python: `uncoil runs --failed --since 24h`) and say that this is not a full check. Only `fixed` means fixed; with few runs the answer is too early to tell, so report the counts.
