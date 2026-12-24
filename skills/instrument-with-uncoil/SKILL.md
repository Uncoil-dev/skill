---
name: instrument-with-uncoil
description: >-
  Add Uncoil tracing to an AI agent project and verify that a first trace arrives. Use when the user wants to set up, add or install Uncoil, trace an agent, or record model and tool calls in a TypeScript/JavaScript or Python project.
allowed-tools:
  - WebFetch(domain:www.uncoil.dev)
  - Bash(npx @uncoil.dev/sdk login *)
  - Bash(npx @uncoil.dev/sdk doctor *)
  - Bash(npx @uncoil.dev/sdk runs *)
---

# Instrument a project with Uncoil

Work in this order. Stop and tell the user if a step fails.

## 1. Look at the project

Find the language (TypeScript/JavaScript or Python), the package manager, and the model SDK or framework in use: `openai`, `@anthropic-ai/sdk`, Vercel AI SDK, LangChain/LangGraph, or none. Find the single place where one agent run starts (request handler, queue worker, `main`). Tell the user what you found in one line.

Fetch the current guide before writing code: `https://www.uncoil.dev/docs/typescript.md` or `https://www.uncoil.dev/docs/python.md`, and `https://www.uncoil.dev/docs/provider-integrations.md`.

## 2. Install

- TypeScript/JavaScript: `@uncoil.dev/sdk` with the project's own package manager. Node.js is required.
- Python: `uncoil-sdk` with the project's own tool (pip, uv, poetry). For providers add extras, for example `uncoil-sdk[login,openai,anthropic,langgraph]`. Always include `login`: the sign-in in step 3 needs it.

## 3. Sign in

Run `npx @uncoil.dev/sdk login`. It prints a web address and a short code; show both to the user and wait for the command to finish. The user signs in, picks or creates a project, and the command saves `UNCOIL_API_KEY` and `UNCOIL_PROJECT_ID` to `.env.local`.

- Never ask the user to paste a key. Never invent or hard-code one.
- Use `--no-browser` when no browser is available.
- Check that `.env.local` is in `.gitignore`. Do not print or commit it.
- The SDKs read their own `UNCOIL_` lines from `.env.local`. Other keys in that file, such as the model key, still have to be loaded by the project: `node --env-file=.env.local <file>` in plain Node, python-dotenv or exported variables in Python.

## 4. Add tracing, with the smallest change that works

One agent run must become one run with its tool calls. `init()` alone records each model call as its own run, and it does not see the Vercel AI SDK.

| Situation | Change |
| --- | --- |
| TypeScript, own loop with `openai` or `@anthropic-ai/sdk` | `await init().ready` once at startup, `traceAgent(fn, { name })` around the agent function, `span(name, fn, { type: "tool" })` around each tool call. |
| Python, own loop with OpenAI or Anthropic | `uncoil.init()` once at startup, `@uncoil.trace_agent(name=...)` on the agent function, `with uncoil.span(name, type="tool"):` around each tool call. |
| Vercel AI SDK | `uncoilMiddleware()` on the model, `traceTools(tools)` on the tools, `traceAgent` around the agent function. |
| LangChain / LangGraph | TypeScript: `callbacks: [new UncoilLangGraphHandler()]`, without `init()`. Python: `uncoil.init()`. |
| OpenAI Agents SDK | TypeScript: `addTraceProcessor(new UncoilTracingProcessor())`, without `init()`. Python: `add_trace_processor(uncoil.openai_agents_processor())`, without `uncoil.init()`. |
| Claude Agent SDK | One new tracer per query, without `init()`: `new UncoilClaudeAgent({ name })` (TypeScript) or `uncoil.claude_agent_tracer(name=...)` with the `uncoil-sdk[claude-agent]` extra (Python). Pass its `hooks()` in the query options and read the messages through its `watch()`. |
| Anything else | Wrap the run entry point with `traceAgent` / `@trace_agent`, and record steps with `span` / `observe`. |

Rules:

- One run = one traced function call. Put `traceAgent` / `@trace_agent` at the run boundary, not around every helper.
- Step `type` is one of `agent`, `llm`, `tool`, `retrieval`, `span`.
- Use either provider wrappers or framework callbacks for a given model call, never both.
- Cost stays zero until a rate card is supplied (`calculateCost` / `calculate_cost`). Offer to add one with the user's own prices; never guess them.
- Set `UNCOIL_CAPTURE_CONTENT=false` where the agent runs to leave out all message and tool text. For single steps, `captureInput: false` works on the wrappers and framework tracers, and in Python `capture_input=False` works on `observe`. A TypeScript `span` has no such option: leave the sensitive value out of what you pass it.
- Do not add tracing twice, and do not change unrelated code.

## 5. Verify

1. Run the agent once for real, on a task that uses a tool. Ask first if that could send a message, spend money or change live data.
2. Run `npx @uncoil.dev/sdk doctor` (Python: `uncoil doctor`). It checks the key, region and network and sends one test trace. If a line fails, fix the cause and run it again. If it says the key and project do not match, repeat step 3 in this folder. The test trace is not the user's agent, so a pass is not the finish.
3. Run `npx @uncoil.dev/sdk runs --json` (Python: `uncoil runs --json`). It lists the newest runs of the last 24 hours. Setup is done only when the run you just made is there as one run and its `spanCount` covers its model and tool calls.

If the run is missing, split into several runs, or has no tool steps, go back to section 4. If it still does not show after a minute, use the `debug-uncoil-traces` skill.

Then tell the user which files changed, the name of the run you found, and where to look: the project's Tracing page in the dashboard (`https://eu.cloud.uncoil.dev/dashboard`). If the run was not found, say plainly that setup is not finished and why.
