# Uncoil plugin for OpenCode

Sends each finished OpenCode reply to [Uncoil](https://www.uncoil.dev): the model, token use, cost, timing and every tool call with its name and errors. Prompts, answers and tool text stay on your machine unless you turn on full content. Works with OpenCode 1.x plugins.

## Install

Copy the single file into the plugins folder, for all projects or one project:

```bash
mkdir -p ~/.config/opencode/plugins
curl -fsSL https://raw.githubusercontent.com/Uncoil-dev/skill/main/opencode/uncoil.js -o ~/.config/opencode/plugins/uncoil.js
```

Set your project key where OpenCode runs, then restart OpenCode:

```bash
export UNCOIL_API_KEY="uncoil_sk_live_..."
```

## Settings

Environment variables, or `~/.config/opencode/uncoil.json`:

```json
{ "apiKey": "uncoil_sk_live_...", "environment": "development", "userId": "me", "tags": ["app:web"] }
```

| Setting | Variable | Default |
| --- | --- | --- |
| `apiKey` | `UNCOIL_API_KEY` | none (nothing is sent) |
| `host` / `region` | `UNCOIL_HOST` / `UNCOIL_REGION` | the region of your key (`eu` or `us`) |
| `enabled` | `UNCOIL_OPENCODE_ENABLED` | `true`; set `false` to switch off. A reply made while it is off is never sent. Switching off works at once; after starting OpenCode with it off, restart to switch it on |
| `environment` | `UNCOIL_ENVIRONMENT` | none |
| `userId` | `UNCOIL_USER_ID` | none |
| `tags` | none | none |
| `content` | `UNCOIL_OPENCODE_CONTENT` | `redacted`; set `full` to also send prompts, answers, tool input and tool output |
| `maxChars` | none | `20000` per prompt, answer or tool output |

Traces carry the `opencode` tag. Replies are sent when a session goes idle. The plugin remembers what it sent in `~/.config/opencode/uncoil-state.json`, so restarting does not send anything twice. Replies made while tracing was off, without a key or before the plugin was installed are never sent, and a reply made with hidden text stays hidden when you turn on full content later.

## What gets sent

By default prompts, answers, tool input and tool output are replaced with `[hidden: N characters]`; the model, tokens, cost, timing and tool names are still sent, and a failed tool sends the first line of its error, cut to 200 characters, with keys, tokens, passwords, emails and your home folder masked. With `content` set to `full`, the text is sent too, cut to `maxChars`, after API keys, tokens, `PASSWORD=`/`SECRET=`-style values, passwords in connection strings and private keys are replaced with `[secret]`. Uncoil also masks emails, phone numbers and card numbers on arrival. This catches common patterns, not every secret, so leave full content off for work you do not want stored.

## Data

With full content, prompts, answers and tool inputs and outputs are sent to Uncoil. The plugin never blocks OpenCode: send errors are ignored and retried when the session next goes idle.

## Develop

```bash
npm test
```

Needs Node 20 or newer. No dependencies.
