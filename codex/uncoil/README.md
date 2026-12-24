# Uncoil plugin for Codex

Sends each finished Codex turn to [Uncoil](https://www.uncoil.dev): the model, token use, timing and every tool call with its name and errors. Prompts, answers and tool text stay on your machine unless you turn on full content. Open the project in Uncoil to see what Codex did and what it cost.

## Install

```bash
codex plugin marketplace add Uncoil-dev/skill
```

Turn on hooks and the plugin in `~/.codex/config.toml` (or `<project>/.codex/config.toml`):

```toml
[features]
hooks = true

[plugins."uncoil@uncoil"]
enabled = true
```

Restart Codex. When **Hooks need review** shows up, open `/hooks` and trust the two Uncoil hooks, `UserPromptSubmit` and `Stop`. Nothing is sent before that.

## Settings

Create an API key on the API keys page of your Uncoil project, then set it where Codex runs:

```bash
export UNCOIL_API_KEY="uncoil_sk_live_..."
```

Or save it in `~/.codex/uncoil.json` (all projects) or `<project>/.codex/uncoil.json`:

```json
{ "api_key": "uncoil_sk_live_...", "environment": "development", "tags": ["team:platform"] }
```

Environment variables win over files, and the project file wins over the home file.

| Setting | Variable | Default |
| --- | --- | --- |
| `api_key` | `UNCOIL_API_KEY` | none (nothing is sent) |
| `host` / `region` | `UNCOIL_HOST` / `UNCOIL_REGION` | the region of your key (`eu` or `us`) |
| `enabled` | `UNCOIL_CODEX_ENABLED` | `true`; set `false` to switch off. A turn made while it is off is never sent |
| `environment` | `UNCOIL_ENVIRONMENT` | none |
| `user_id` | `UNCOIL_USER_ID` | none |
| `repo` | `UNCOIL_REPO` | name of the folder that holds `.git`, sent as a `repo:<name>` tag (only the name, never the path); empty turns it off |
| `tags` | `UNCOIL_CODEX_TAGS` (comma separated) | none |
| `content` | `UNCOIL_CODEX_CONTENT` | `redacted`; set `full` to also send prompts, answers, tool input and tool output |
| `max_chars` | `UNCOIL_CODEX_MAX_CHARS` | `20000` per prompt, answer or tool output |
| `debug` | `UNCOIL_CODEX_DEBUG` | `false`; set `true` to write what the plugin did to `~/.codex/uncoil-state/debug.log` |

Every trace carries the `codex` tag and the Codex session id, so a session reads as one conversation.

## What gets sent

By default prompts, answers, tool input and tool output are replaced with `[hidden: N characters]`; the model, tokens, timing, tool names and whether a tool failed (such as `exit code 1`) are still sent. With `content` set to `full`, the text is sent too, cut to `max_chars`, after API keys, tokens, `PASSWORD=`/`SECRET=`-style values, passwords in connection strings and private keys are replaced with `[secret]`. Uncoil also masks emails, phone numbers and card numbers on arrival. This catches common patterns, not every secret, so leave full content off for work you do not want stored.

## Codex versions

Works with old and new session files. Codex 0.150 changed how it writes them, and plugin versions before 0.2.3 sent those turns without the prompt and without marking failed commands. Turns that were already sent stay as they are.

Plugin versions before 0.2.4 never sent the last turn of a session, so a one-off `codex exec` run did not show up at all.

With newer models Codex runs its commands from a script, so a trace shows one `exec` step per script. The step is marked as failed when the script or any command, file change or MCP call in it failed.

## When a turn is sent

Codex marks a turn as finished only after its `Stop` hooks have run. The hook therefore starts a short background process and returns right away. That process waits for the end mark, sends the turn and stops. If Codex is stopped before it writes the mark, or another `Stop` hook works for longer, the process ends after two minutes without a new line in the session file, and the turn is sent after the next one in the same session.

A turn that fails or that you interrupt is sent after the next turn in the same session. Codex runs no `Stop` hook for it, so if it is the last one it stays unsent. A manual `/compact` is not sent and its tokens are not counted, because no hook tells the plugin whether tracing was on.

If Codex is the main process of a container that stops as soon as `codex exec` ends, the background process stops with it. Keep the container open for a few seconds after the run.

## Costs

The plugin sends the input tokens of each turn with the part read from the prompt cache and the part written to it, and Uncoil prices each part at its own rate. Versions before 0.2.2 left those two counts out, so cached tokens were priced like new input. Turns that an older version already sent keep their old cost. Run `codex plugin marketplace upgrade` and restart Codex to update. Codex then asks you to trust the hook again. Until you do, nothing is sent, also not from `codex exec`. Turns made in that time, and turns an older version had not sent yet, stay unsent.

## Data

With `content` set to `full`, prompts, answers and tool inputs and outputs are sent to Uncoil. Uncoil removes obvious secrets and masks emails, phone numbers and card numbers, but do not trace sessions you do not want stored there. If Uncoil cannot be reached, one background process per session tries again every minute, until ten minutes after the newest turn. After that the unsent turns go with the next one. Turns that are still unsent go out with the newest settings, except that a turn made with hidden text stays hidden when you turn on full content later. A turn made without a key goes out hidden. Of a turn made while tracing was off, nothing is sent, not even the model or the tool names. The plugin writes the setting down when a turn starts and when it ends, and the strictest one counts.

## Develop

```bash
npm test
```

Needs Node 20 or newer. No dependencies.
