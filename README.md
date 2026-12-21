# Uncoil for coding agents

Skills and plugins for [Uncoil](https://www.uncoil.dev), the observability platform for AI agents.

| Tool | What you get | Folder |
| --- | --- | --- |
| Claude Code and Cursor | Skills that add tracing, debug traces and migrate from other tools | [`skills/`](skills) |
| Claude Code | A plugin that sends every Claude Code turn to Uncoil as a trace | [`claude-code/uncoil-tracing`](claude-code/uncoil-tracing) |
| Codex | A plugin that sends every Codex turn to Uncoil as a trace | [`codex/uncoil`](codex/uncoil) |
| Claude Code and Codex | A free CLI that shows spend per day, repo and session, and why a session cost so much | [`spend`](spend) |
| OpenCode | A plugin that sends every OpenCode reply to Uncoil as a trace | [`opencode`](opencode) |
| Antigravity | The skills plus the Uncoil docs and trace servers | [`.antigravity-plugin`](.antigravity-plugin) |

## Connect any coding agent in one sentence

Tell your agent:

> Connect this agent to Uncoil by following https://raw.githubusercontent.com/Uncoil-dev/skill/main/skills/connect-uncoil/SKILL.md

It runs the browser sign-in (you click Connect once), saves the key to `~/.uncoil/.env`, which every plugin here reads, and turns on tracing for itself.

## Skills for Claude Code and other agents

Skills teach Claude Code (and other agents that read the Agent Skills format) how to work with Uncoil.

## Skills

| Skill | What it does |
| --- | --- |
| [`uncoil`](skills/uncoil/SKILL.md) | Main skill. Looks up current Uncoil docs and applies the SDK rules that every Uncoil task needs. |
| [`connect-uncoil`](skills/connect-uncoil/SKILL.md) | Connects the coding agent itself (Claude Code, Codex, OpenCode) with one browser click, so every session shows its cost and steps. |
| [`instrument-with-uncoil`](skills/instrument-with-uncoil/SKILL.md) | Adds tracing to an agent project, signs in from the terminal and verifies that a first trace arrives. |
| [`debug-uncoil-traces`](skills/debug-uncoil-traces/SKILL.md) | Finds out why runs are missing, steps are flat, cost is zero or calls appear twice. |
| [`migrate-to-uncoil`](skills/migrate-to-uncoil/SKILL.md) | Moves tracing from LangSmith, Helicone, an OpenTelemetry setup or another tool to Uncoil. |
| [`debug-failed-run`](skills/debug-failed-run/SKILL.md) | Looks up a failed run through the Uncoil trace server, reads the first bad step and proposes a fix. |
| [`find-agent-failures`](skills/find-agent-failures/SKILL.md) | Finds where the agent fails, groups failures by cause and turns the biggest groups into fixes and test cases. |
| [`cut-ai-costs-with-uncoil`](skills/cut-ai-costs-with-uncoil/SKILL.md) | Finds where the agent spends money and shows the expected savings in a table. |
| [`write-prompts-with-uncoil`](skills/write-prompts-with-uncoil/SKILL.md) | Improves a prompt from real traces, tests it and ships it as a versioned prompt. |
| [`manage-prompts-with-uncoil`](skills/manage-prompts-with-uncoil/SKILL.md) | Moves hardcoded prompts into Uncoil managed prompts that change without a deploy. |
| [`build-test-dataset`](skills/build-test-dataset/SKILL.md) | Builds a small, balanced test dataset from real traces. |
| [`set-up-ai-quality-tests`](skills/set-up-ai-quality-tests/SKILL.md) | Sets up repeatable quality tests with scores and a pass bar. |
| [`tune-ai-judge`](skills/tune-ai-judge/SKILL.md) | Builds an AI judge and tunes it against answers a person has labeled. |
| [`grade-ai-checks`](skills/grade-ai-checks/SKILL.md) | Grades the project's AI checks with your own agent, on your own model plan. |
| [`add-quality-checks-to-ci`](skills/add-quality-checks-to-ci/SKILL.md) | Runs quality checks on every pull request and fails the build when quality drops. |

The plugin also registers the read-only Uncoil docs server (`https://www.uncoil.dev/api/docs/mcp`), so Claude can search and read the documentation. It also registers the trace server (`https://www.uncoil.dev/api/mcp`), which reads the project key from the `UNCOIL_API_KEY` environment variable. Claude can list and read runs and AI checks through it, and `save_ai_check_grade` saves a grade you ask for.

## Install

In Claude Code (v2.1.292 or later), one command from your shell adds the marketplace and installs the plugin:

```bash
claude plugin install uncoil --marketplace Uncoil-dev/skill
```

Or step by step, in a shell or inside a session:

```
/plugin marketplace add Uncoil-dev/skill
/plugin install uncoil@uncoil
```

Then start Claude Code in your agent's project and ask: "Add Uncoil tracing to this project." The `instrument-with-uncoil` skill installs the SDK, opens a browser sign-in and checks that a first trace arrives. Check the install with `claude plugin details uncoil`.

The trace server (`uncoil-traces`) reads the project key from `UNCOIL_API_KEY`. Until that variable is set in the shell that starts Claude Code, `/mcp` shows the server as failed with a 401. The docs server and all skills work without it.

In Cursor, open Customize in the sidebar, find the Uncoil plugin and select Install. Until the listing is live, add this repository as a team marketplace (Dashboard, Plugins & MCPs, Import from Repo), or copy the bundle to `~/.cursor/plugins/local/uncoil` and reload the window:

```bash
node scripts/bundle.mjs ~/.cursor/plugins/local/uncoil
```

Or install only the skills with the skills CLI:

```bash
npx skills add Uncoil-dev/skill
```

Or clone the repository and copy a folder from `skills/` into `~/.claude/skills/`.

## Claude Code tracing plugin

Sends each finished Claude Code turn (model calls, tool calls and their errors, token use, answer) to your Uncoil project, so you can see what Claude Code did and what it cost.

```
/plugin marketplace add Uncoil-dev/skill
/plugin install uncoil-tracing@uncoil
```

Start a new session: your browser opens to sign up or sign in, and one click connects it. No key to copy. You can still set `UNCOIL_API_KEY` yourself. Full settings are in [`claude-code/uncoil-tracing/README.md`](claude-code/uncoil-tracing/README.md).

## Codex plugin

Sends each finished Codex turn (model call, tool calls, token use, answer) to your Uncoil project.

```bash
codex plugin marketplace add Uncoil-dev/skill
```

Then turn on hooks and the plugin in `~/.codex/config.toml`:

```toml
[features]
hooks = true

[plugins."uncoil@uncoil"]
enabled = true
```

Set your project key where Codex runs, for example `export UNCOIL_API_KEY=uncoil_sk_live_...`, then restart Codex and trust the Uncoil `Stop` hook in `/hooks`. Nothing is sent before you trust it. Full settings are in [`codex/uncoil/README.md`](codex/uncoil/README.md).

## OpenCode plugin

Sends each finished OpenCode reply and its tool calls to your Uncoil project. Copy one file:

```bash
mkdir -p ~/.config/opencode/plugins
curl -fsSL https://raw.githubusercontent.com/Uncoil-dev/skill/main/opencode/uncoil.js -o ~/.config/opencode/plugins/uncoil.js
export UNCOIL_API_KEY=uncoil_sk_live_...
```

Restart OpenCode. Full settings are in [`opencode/README.md`](opencode/README.md).

## Antigravity plugin

The same skills, plus the read-only Uncoil docs server and the trace server. The plugin manifest is `.antigravity-plugin/plugin.json` and the servers are in `mcp_config.json`. Install it from a clone:

```bash
git clone https://github.com/Uncoil-dev/skill uncoil-skill
agy plugin install ./uncoil-skill
```

Antigravity asks for your project key (`UNCOIL_API_KEY`) before it turns on the trace server.

## Use it

Ask in plain words. Claude picks the right skill:

- "Add Uncoil tracing to this project."
- "My traces do not show up. Check why."
- "Record thumbs up and down feedback on each run."
- "Move this app from LangSmith to Uncoil."

## Keys and data

Skills never ask you to paste an API key into chat. Sign in with `npx @uncoil.dev/sdk login`, which saves the key to `.env.local` for the folder. Keep that file out of git.

## Contribute

Edit the files in `skills/`, then run `node scripts/validate.mjs`. It also checks the Antigravity manifest, logo and `mcp_config.json`. Plugin tests: `cd codex/uncoil && npm test`, `cd opencode && npm test` and `cd claude-code/uncoil-tracing && npm test`. The same checks run in CI.

## License

MIT
