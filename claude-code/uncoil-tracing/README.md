# Uncoil tracing for Claude Code

Sends each finished Claude Code turn to your Uncoil project as one run: every model call with its model, tokens and timing, and every tool call with its name, timing and whether it failed. Prompts, answers and tool text stay on your machine unless you turn on full content; a failed step sends only its first error line, cleaned. Turns from one session group into one conversation, and runs carry a `claude-code` tag. When the repository's origin is on GitHub, runs also carry a `github:owner/name` tag, so the "Fix with Claude Code" button in Uncoil opens your own clone of that repository.

It has no dependencies. Sending happens right after each answer, once that answer is in the session file, usually in well under a second, and stops after 20 seconds at most. If Uncoil cannot be reached, the plugin gives up after about a second, or eight when the server does not answer, waits a minute before trying again, and sends the turn after a later one.

## Install

```
/plugin marketplace add Uncoil-dev/skill
/plugin install uncoil-tracing@uncoil
```

Start a new Claude Code session. If no project key is set, your browser opens an Uncoil page: sign up or sign in and approve. That creates a project named after your repo, saves its key to `~/.claude/uncoil.json`, and tracing starts with the next answer. No key to copy.

Prefer to set the key yourself? Export it where Claude Code runs, or put it in the `env` block of `~/.claude/settings.json`:

```bash
export UNCOIL_API_KEY=uncoil_sk_live_...
```

Nothing is sent without a key. Set `UNCOIL_CLAUDE_CODE_ENABLED=false` to stop the sign-in page from opening.

## Settings

Settings come from `~/.claude/uncoil.json`, then `<project>/.claude/uncoil.json`, then environment variables. Later sources win.

| Environment variable | File key | Default | What it does |
| --- | --- | --- | --- |
| `UNCOIL_API_KEY` | `api_key` | saved by the browser sign-in | Project key. |
| `UNCOIL_REGION` | `region` | from the key, else `eu` | `eu` or `us`. |
| `UNCOIL_HOST` | `host` | region host | Send to another Uncoil host. |
| `UNCOIL_CLAUDE_CODE_ENABLED` | `enabled` | `true` | Set to `false` to stop sending, for example in one project. A turn made while it is off is never sent, with its subagents. |
| `UNCOIL_CLAUDE_CODE_TAGS` | `tags` | none | Extra tags, comma separated. |
| `UNCOIL_ENVIRONMENT` | `environment` | none | Environment label on every run. |
| `UNCOIL_USER_ID` | `user_id` | none | End user id on every run, to split cost by person. |
| `UNCOIL_REPO` | `repo` | name of the folder that holds `.git` | Sent as a `repo:<name>` tag so the Costs page can split spend by repo. Only the folder name is sent. Set to an empty value to leave it off. |
| `UNCOIL_CLAUDE_CODE_CONTENT` | `content` | `redacted` | Set to `full` to also send prompts, answers, tool input and tool output. |
| `UNCOIL_CLAUDE_CODE_MAX_CHARS` | `max_chars` | `20000` | Longest prompt, answer or tool output sent; longer text is cut. |
| `UNCOIL_CLAUDE_CODE_DEBUG` | `debug` | `false` | Log what the hook does to stderr. |

## What gets sent

By default only the shape of each turn is sent: model, tokens, cache split, timing, tool names, which tools failed, the session id, tags and the repo folder name. Prompts, answers, tool input and tool output are replaced with `[hidden: N characters]`. A failed step still says what failed, so you can fix it from Uncoil: the last program a shell step ran (its name only), its exit code, and the first line of its error, for example `ls exited with code 2: ls: cannot access '~/repo/src/app': No such file or directory`. That one line is cut to 200 characters, and keys, tokens, passwords, emails and your home folder are masked before it leaves your machine.

A turn made with hidden text stays hidden, also when it could not be sent yet and you turn on full content before it goes out. The same goes for a turn made without a key.

With `content` set to `full`, that text is sent too, cut to `max_chars`. Before it leaves your machine, API keys, tokens, `PASSWORD=`/`SECRET=`-style values, passwords in connection strings and private keys are replaced with `[secret]`. Uncoil also masks emails, phone numbers and card numbers on arrival. This catches common patterns, not every secret, so leave full content off for work you do not want stored.

Input tokens include cached tokens; the cache split is kept on each model call, with the part written for an hour when Claude Code records it. A call made in fast mode is marked, because it costs twice as much.

Subagents are part of the turn that started them. Their model calls and tool calls sit under the tool call that launched them, follow the same rules for hidden text, and count toward your plan's steps like any other, so sessions that use many subagents reach the monthly limit sooner. When starting a subagent fails, only "Agent returned an error" is sent, because that message can list your agent names. When a background subagent ends after its turn, the rest of its work is added to that turn after the next answer. Each model call is sent once, also when a session is resumed or forked.

The calls Claude Code makes to summarize a conversation, when you type `/compact` or when it runs out of room, are counted in the turn that was open, or under the subagent whose work was summarized. Only their model, tokens and timing are sent, also with full content on: never the summary. A summary goes out after the next answer. Older Claude Code versions do not record these calls, so they are missing there.

Some calls are not in the files Claude Code writes, so they are missing: the one behind each web search, with its search fee, and small ones it makes on its own, such as naming the session.

Versions before 0.4.3 often missed the last reply of a turn in the terminal, because Claude Code writes it just after the hook starts. Turns an older version already sent stay as they are.

## How it works

A `SessionStart` hook starts the browser sign-in when no key is set; a small background process waits for your approval and saves the key. A `Stop` hook reads the session transcript and the files of its subagents after each answer and sends the turns it has not sent before. It remembers sent turns in `~/.claude/uncoil-state`, and with which setting each turn was made. A turn made while tracing was off is never sent, and one made with hidden text stays hidden when you turn on full content later. A `UserPromptSubmit` hook writes the setting down when a turn starts, and if it changes before the end, the strictest one counts. For a background subagent that includes the turns made while it worked. When Claude Code does not say which turn started some background work, the text of its notice stays hidden, also with full content. A turn that fails or that you interrupt is sent with the next turn in the same session.

## Test

```bash
npm test
```
