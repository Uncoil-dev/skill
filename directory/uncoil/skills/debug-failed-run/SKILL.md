---
name: debug-failed-run
description: >-
  Look up a failed agent run through the Uncoil trace server, read the first failing step and propose a fix. Use when the user says a run failed, asks what went wrong in a recent run, or wants the agent's latest errors looked at from the editor.
---

# Debug a failed run

This skill uses the `uncoil-traces` MCP server (tools `find_failed_runs`, `list_runs`, `get_run`, `get_span`). It only sees the project that the API key belongs to. Its tools read runs, and `save_ai_check_grade` saves a grade on a run.

## 0. Check the connection

The server uses the Uncoil project key from this plugin's settings. If the tools are missing or return 401, tell the user to open `/plugin` in Claude Code, choose this plugin, configure its Uncoil project key and start a new session. Never ask for the key in chat, never write it into a file or config.

## 1. Find the run

- User gave a run id: go to step 2.
- Otherwise call `find_failed_runs` (last 24 hours, newest first). If it is empty, call `list_runs` with `status: "failed"`, then tell the user no recent failure exists rather than guessing.
- If several runs fail with the same error, pick the newest and mention the count.

## 2. Read the run

Call `get_run` with the run id. It returns totals, the first error and up to five failing steps. Work from the first failing step: later errors are usually fallout from it. Text is redacted and cut to 300 characters, so do not claim details that are not shown.

## 3. Find the cause in the code

Search the project for the tool, model call or function named in the failing step and read it. Decide which it is:

| Error looks like | Likely cause |
| --- | --- |
| Timeout, 429, 5xx | Provider or network; add retry or backoff |
| Validation or bad arguments | The model called a tool with the wrong input; fix the schema or prompt |
| Exception in own code | Ordinary bug; fix it |
| Empty or wrong output, no error | Not visible here; read the trace in the dashboard |

## 4. Propose the fix

Give the run id, the failing step, the cause and one concrete change. Make the change only if the user asked for it. If the run cannot be explained from what the server returned, say so and point to the run in the Uncoil dashboard.
