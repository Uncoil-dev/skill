---
name: instrument-with-uncoil
description: >-
  Add Uncoil tracing to an AI agent project and verify that a first trace arrives. Use when the user wants to set up, add or install Uncoil, trace an agent, or record model and tool calls in a TypeScript/JavaScript or Python project.
---

# Instrument a project with Uncoil

Work in this order. Stop and tell the user if a step fails.

## 1. Look at the project

Find the language (TypeScript/JavaScript or Python), the package manager, and the model SDK or framework in use: `openai`, `@anthropic-ai/sdk`, Vercel AI SDK, LangChain/LangGraph, or none. Find the single place where one agent run starts (request handler, queue worker, `main`). Tell the user what you found in one line.

Before you change any file, check that this machine can reach Uncoil (`us.cloud.uncoil.dev` for a US project):

- Make one request to `https://eu.cloud.uncoil.dev` from the project's own runtime, because the SDK uses the same connection.
- Node.js ignores proxy variables. If the request fails and `HTTPS_PROXY` is set, try once more with `NODE_USE_ENV_PROXY=1` (Node 22.21 or later).

Any answer from the site is fine, also a redirect. No answer, or a proxy that refuses, means the network or sandbox blocks the host. Tell the user at once which host has to be allowed, before you edit anything, and do not look for a way around the block. Still do sections 2 and 4, skip 3 and 5, and say that setup is not finished. End with the exact commands to run on their own machine: install, sign in, run the agent, `doctor`, `runs`.

Take names and options from the `typescript` or `python` page and the `provider-integrations` page (with `read_doc` from the `uncoil-docs` server), not from memory.

## 2. Install

Tell the user which package you add before you add it. Both are published by Uncoil, with install steps at `https://www.uncoil.dev/docs/quickstart`.

- TypeScript/JavaScript: `@uncoil.dev/sdk` with the project's own package manager. Node.js is required.
- Python: `uncoil-sdk[login]` with the project's own package manager, inside the project's virtual environment. Create the environment if there is none. Add `uncoil-sdk` to `requirements.txt` or `pyproject.toml`; only sign-in needs the `login` extra. For providers add extras, for example `uncoil-sdk[login,openai,anthropic,langgraph]`.

## 3. Sign in

Run `node_modules/.bin/uncoil login` (Python: `uncoil login`). That is the command of the SDK you just installed in the project, so nothing is downloaded. If the project keeps its packages somewhere else, run `uncoil` the way the project runs its other tools. It prints a web address and a short code, then waits for the user for up to 10 minutes. Run it in the background, show the address and code to the user, and go on when the command has finished. The user signs in, picks or creates a project, and the command saves `UNCOIL_API_KEY` and `UNCOIL_PROJECT_ID` to `.env.local`.

- Never ask the user to paste a key. Never invent or hard-code one.
- Use `--no-browser` when no browser is available.
- Check that `.env.local` is in `.gitignore`. Do not print or commit it.
- The SDKs read their own `UNCOIL_` lines from `.env.local`. Other keys in that file, such as the model key, still have to be loaded by the project: `node --env-file=.env.local <file>` in plain Node, python-dotenv or exported variables in Python.

## 4. Add tracing, with the smallest change that works

One agent run must become one run with its tool calls. `init()` alone records each model call as its own run, and it does not see the Vercel AI SDK.

| Situation | Change |
| --- | --- |
| TypeScript, own loop with `openai` or `@anthropic-ai/sdk` | `await init().ready` once at startup, `traceAgent(fn, { name })` around the agent function, `span(name, fn, { type: "tool", input: args })` around each tool call. |
| Python, own loop with OpenAI or Anthropic | `uncoil.init()` once at startup, `@uncoil.trace_agent(name=...)` on the agent function, `with uncoil.span(name, type="tool", input=args) as step:` around each tool call and `step.set_output(result)` in it. |
| Vercel AI SDK | `uncoilMiddleware()` on the model, `traceTools(tools)` on the tools, `traceAgent` around the agent function. |
| LangChain / LangGraph | TypeScript: `callbacks: [new UncoilLangGraphHandler()]`, without `init()`. Python: pass `config={"callbacks": [uncoil.langgraph_callback()]}` when you invoke it, without `uncoil.init()`, which would record each model call twice. Put no `observe` or `span` on `@tool` functions: the callback records them. |
| OpenAI Agents SDK | TypeScript: `addTraceProcessor(new UncoilTracingProcessor())`, without `init()`. Python: `add_trace_processor(uncoil.openai_agents_processor())`, without `uncoil.init()`. |
| Claude Agent SDK | One new tracer per query, without `init()`: `new UncoilClaudeAgent({ name })` (TypeScript) or `uncoil.claude_agent_tracer(name=...)` with the `uncoil-sdk[claude-agent]` extra (Python). Pass its `hooks()` in the query options and read the messages through its `watch()`. |
| Model calls made with a plain HTTP request or another library | `init()` does not see them, so leave it out. Trace the agent function and tools as in the first two rows, and run each model call in a span with type `llm`. Set the model and tokens from the reply, or the cost is missing: `step.set({ model, inputTokens, outputTokens })` or `step.set(model=..., input_tokens=..., output_tokens=...)`. |
| Anything else | Wrap the run entry point with `traceAgent` / `@trace_agent`, and record steps with `span` / `observe`. |

Rules:

- One run = one traced function call. Put `traceAgent` / `@trace_agent` at the run boundary, not around every helper.
- Step `type` is one of `agent`, `llm`, `tool`, `retrieval`, `span`.
- Use either provider wrappers or framework callbacks for a given model call, never both.
- Cost needs the model name and token counts. Uncoil prices well-known models at public list prices. For another model or the user's own rates, they add a price under Model Definitions in the project's settings. Never guess a price.
- Set `UNCOIL_CAPTURE_CONTENT=false` where the agent runs to leave out all message and tool text. For single steps, `captureInput: false` works on the wrappers and framework tracers, and in Python `capture_input=False` works on `observe`. A TypeScript `span` has no such option: leave the sensitive value out of what you pass it.
- A run counts as failed only when an error leaves the traced function. If that function catches its own errors and returns something like `{ status: "failed" }`, move the body of its `try` into a function of its own, trace that one, and call it inside the `try`. If the body also returns a failure without an error, throw there and let the `catch` return it.
- Set token counts only from the reply. If it has none, leave them out.
- Do not add tracing twice, and do not change unrelated code.

## 5. Verify

1. Run the agent once for real, on a task that uses a tool. Ask first if that could send a message, spend money or change live data.
2. Run `node_modules/.bin/uncoil doctor` (Python: `uncoil doctor`). It checks the key, region and network, sends one test trace and looks for the run you just made. It exits with code 1 until that run has arrived. If a line fails, fix the cause and run it again. If it says the key and project do not match, repeat step 3 in this folder. Ignore a hint to install a model library the project does not use. The test trace alone does not count as the user's agent.
3. Run `node_modules/.bin/uncoil runs --json` (Python: `uncoil runs --json`). It lists the newest runs of the last 24 hours. Setup is done only when the run you just made is there as one run (check `startedAt`, older runs are listed too) and its `spanCount` covers its model and tool calls.

If the run is missing, split into several runs, or has no tool steps, go back to section 4. If it still does not show after a minute, use the `debug-uncoil-traces` skill.

Then tell the user which files changed, the name of the run you found, and where to look: the project's Tracing page in the dashboard (`https://eu.cloud.uncoil.dev/dashboard`). If the run was not found, say plainly that setup is not finished and why.

Tell them two more things about the key, because `.env.local` stays on this computer:

- `UNCOIL_API_KEY` has to be set where the app is hosted too, or the deployed agent records nothing.
- Editors do not load `.env.local`. To let Claude read runs with the `uncoil-traces` tools, the user opens `/plugin` in Claude Code, chooses this plugin and configures its Uncoil project key.
