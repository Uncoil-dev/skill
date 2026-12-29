# Uncoil for Claude Code

Skills that add Uncoil tracing to an AI agent you build, debug its failed runs, cut its cost and move over from another tracing tool. The plugin also registers two servers: one to read the Uncoil docs, and one to read the runs in your own Uncoil project.

## Try it

- "Add Uncoil tracing to this agent and check that a run arrives."
- "My agent's last run failed. Find the failing step in Uncoil and propose a fix."
- "Set up quality tests for this agent, so a prompt change can't make it worse unnoticed."

## What this plugin runs, sends and fetches

The plugin has no hooks, no scripts and no background process. It does not record or send your Claude Code sessions.

| What | When | Where to |
| --- | --- | --- |
| A connection check to both servers, with your key if you filled it in | At the start of each Claude Code session | `eu.cloud.uncoil.dev` |
| The words Claude searches for and the page names it opens in the docs | When a skill looks something up | `eu.cloud.uncoil.dev/api/docs/mcp`, no key |
| Your key, the ids and filters for the runs Claude reads, and grades you ask it to save | When Claude reads runs or saves a grade. Works only with a key | `eu.cloud.uncoil.dev/api/mcp` |

Uncoil runs both servers. The run server answers with runs from the project the key belongs to, which can hold your agent's prompts and answers. One tool, `save_ai_check_grade`, saves a grade on a run. The others only read.

## What a skill can change in your project

Only when you ask for it, and with Claude's usual permission questions:

- The setup skill adds Uncoil's own package to your project: [`@uncoil.dev/sdk`](https://www.npmjs.com/package/@uncoil.dev/sdk) for JavaScript or [`uncoil-sdk`](https://pypi.org/project/uncoil-sdk/) for Python. Install steps: https://www.uncoil.dev/docs/quickstart
- It then runs that installed package to sign you in through your browser, to test the connection (this sends one test run) and to list your newest runs. Signing in saves the project key and project id in `.env.local` in your project, and may add that file to `.gitignore`. If you choose a project you already have, its key is replaced, after you confirm.
- From then on **the agent you build** sends its runs to your Uncoil project, at `eu.cloud.uncoil.dev` for a project in the EU: model and tool calls, with their inputs and outputs, tokens, timing and errors. Uncoil removes some common kinds of secrets, not all of them, and cuts long text. Set `UNCOIL_CAPTURE_CONTENT=false` where the agent runs to leave out all message and tool text.
- Uncoil's package keeps the ids of your agent's recent runs in `~/.uncoil/runs`, without prompts or answers. The connection test sends those ids to Uncoil to check that a run arrived. Set `UNCOIL_SPOOL=off` to keep no list.
- The migration skill can send old runs from another tool to your Uncoil project, with the key in `UNCOIL_API_KEY`, after asking you.
- Other skills can write test cases, a test script and a CI job, and change your agent's prompts or code.

## Turn it off

- Reading runs in Claude: clear the key in the plugin's settings under `/plugin`. To stop both servers, turn the plugin off there.
- Your agent's tracing: remove `UNCOIL_API_KEY` where the agent runs, also from `.env.local` and `.env`, or remove the tracing code.

## Key

The key is optional. Without it the skills and the docs work, and Claude can't read your runs. You fill it in under `/plugin`, in the plugin's settings, and Claude Code stores it apart from your normal settings. The two servers never get a key from your environment.

Privacy policy: https://www.uncoil.dev/privacy. Help: https://github.com/Uncoil-dev/skill/issues
