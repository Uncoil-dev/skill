---
name: connect-uncoil
description: >-
  Connect the coding agent itself (Claude Code, Codex, OpenCode, Cursor or another agent) to Uncoil so every session shows up with its cost, steps and failures. Use when the user says "connect to Uncoil", "trace this agent", "track my Claude Code spend" or similar. One browser click, no key to copy.
allowed-tools:
  - Bash(npx @uncoil.dev/sdk login *)
  - Bash(npx -y @uncoil.dev/sdk login *)
---

# Connect this coding agent to Uncoil

The user should only have to click once in the browser. Never ask them to paste a key, and never print the key.

## 1. Sign in (one click for the user)

Find the user's home folder as an absolute path (`echo $HOME`, or `echo %USERPROFILE%` on Windows cmd). Name the project after the current repo folder. Then run, with the absolute path filled in:

```bash
mkdir -p "<home>/.uncoil" && touch "<home>/.uncoil/.env"
npx -y @uncoil.dev/sdk login --new "<repo folder name>" --env-file "<home>/.uncoil/.env"
```

Create the file first: Node itself reads `--env-file` and stops with "not found" when the file is missing. On Windows PowerShell use `New-Item -Force` for the folder and file. Behind an HTTP proxy, run the command with `NODE_USE_ENV_PROXY=1` so Node's fetch uses it.

It opens the browser and prints a link and a code. Show both to the user in one line ("Click Connect on the page that just opened"), then wait for the command to finish. The user signs up or signs in and clicks Connect. The key is saved to `~/.uncoil/.env`, which every Uncoil coding-agent plugin reads. If the command could not open a browser, the printed link works too.

Skip this step when `~/.uncoil/.env` already has `UNCOIL_API_KEY`.

## 2. Turn on tracing for the agent you are

Do only the part for yourself. Merge into existing files; never drop other settings.

- **Claude Code**: in `~/.claude/settings.json` add the marketplace and turn on the plugin, then tell the user to start a new session:
  ```json
  {
    "extraKnownMarketplaces": { "uncoil": { "source": { "source": "github", "repo": "Uncoil-dev/skill" } } },
    "enabledPlugins": { "uncoil-tracing@uncoil": true }
  }
  ```
- **Codex**: run `codex plugin marketplace add Uncoil-dev/skill`, then in `~/.codex/config.toml` set `hooks = true` under `[features]` and `enabled = true` under `[plugins."uncoil@uncoil"]`. Tell the user to restart Codex and trust the Uncoil `Stop` hook in `/hooks`.
- **OpenCode**: download `https://raw.githubusercontent.com/Uncoil-dev/skill/main/opencode/uncoil.js` into `~/.config/opencode/plugins/uncoil.js`, then tell the user to restart OpenCode.
- **Any other agent** (Cursor, Windsurf, Gemini CLI and others): add the trace server `https://www.uncoil.dev/api/mcp` to the agent's MCP settings with header `Authorization: Bearer ${UNCOIL_API_KEY}` read from `~/.uncoil/.env`, so you can read runs and grade AI checks. Session tracing for these agents is not available yet; say so plainly.

## 3. Confirm

Prompts, answers and tool text are hidden by default; only model, tokens, timing, tool names and failures are sent. Tell the user that in one line, and that the first session appears on the Tracing page of the new project after the next answer.

If anything fails, say what failed and stop. Do not work around a failed sign-in by asking for a key.
