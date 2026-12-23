# pointsman

A Claude Code plugin that shows where your usage goes, cuts the biggest waste while you work, and measures what it saved.
It works for any kind of work, not only code.

Free, and for one person on their own computer. For a whole team's spend, see [pointsman.ai](https://pointsman.ai).

## What it does

**Shows you**
- **Report:** your last 30 days, chat by chat. What each chat cost, where it wasted usage, and what to do next time.
- **Status line:** under the prompt, how full the chat is, how much of your 5-hour limit is used, and the tokens each message sent.

  ```
  context ▰▰▰▱▱▱▱▱ 34%   5h ▰▰▰▰▰▰▱▱ 70% ⚠ 14:20   per msg ▂▁▃▂█ 233k   ⏳ 12m
  ```

  | Icon | Meaning |
  |---|---|
  | `⚠ 14:20` | At this pace the limit runs out at 14:20, before it resets. The week shows only when this is true of it. |
  | `↻ 14:20` | The 5-hour limit resets at 14:20. Shown from 60%. |
  | `⏳ 12m` | The prompt cache expires in 12 minutes. Send something before then and it stays cheap. Yellow near the end. |
  | `❄ 142k` | The cache has expired: your next message loads 142k tokens again at full price. |

  A `–` means Claude Code has no reading yet, as before a chat's first reply. The 5-hour limit is left out if you pay per token.
  A message's bar is yellow above your average and red for the biggest.
  Your own status line, if you have one, stays above it.

**Saves for you**
- **Cheaper helpers:** look-up helpers (subagents) run on Haiku. General and planning helpers run on Sonnet when your main model is Opus or Fable. If a Sonnet helper's last test fails, Claude is told to redo the work on Opus. Your main model never changes.
- **Fresh chat:** offers a clean chat, with a short handoff note, when new work starts, when a big chat has gone cold, or when a chat passes 300K tokens.
- **Warm cache** (off unless you turn it on): keeps a big chat ready over a short break, so it is not loaded and paid for again. It is the only feature that sends a request, see [Privacy](#privacy).
- **1-hour cache:** if you pay per token and your breaks often run past 5 minutes, asks once whether to turn on Claude Code's 1-hour prompt cache. It sends nothing.

**Warns you**
- **Helper Guard:** asks you before helpers use up your 5-hour limit.
- **Unused tools:** lists plugins and servers you pay for in every request but never use.

**Proves it**
- In 1 chat of 10 the plugin only watches. The report compares those chats with the rest.

A helper keeps its model if you, Claude or a workflow named one.
Your own agent types change only if you pick the cheaper model when Helper Guard asks.

## Install

```
claude plugin install pointsman --marketplace insummary/pointsman
```

The install may print two notes. Neither is an error:

- **"userConfig options not yet set"**: every setting has a default.
- **"A hook may approve or rewrite every tool call"**: Claude Code says this of any plugin that listens to tool calls. This one only notes which files were read or edited and which tests and commits ran. It never approves, blocks or changes a tool call.

Restart Claude Code. There is nothing to set up. Checked on Claude Code 2.1.352.

If you use more than one Claude login (`CLAUDE_CONFIG_DIR`), install it in each one you want it in.

**Update**, then restart:

```
claude plugin marketplace update pointsman
claude plugin update pointsman@pointsman
```

**Remove:** `claude plugin uninstall pointsman@pointsman`

## If the status line looks wrong

| What you see | Why |
|---|---|
| No line | Restart Claude Code: a session keeps the version it started with. The line is drawn in the terminal only. The desktop app and editors show the limits as plain text. |
| `–` instead of a number | There is no reading until the first reply. This includes the cache of a chat you resumed. |
| Two lines | The other one is your own `statusLine`. Remove it from your Claude settings file to keep only this one. |
| `per msg` or `⏳` missing | The window is narrow. `per msg` goes first, then the cache. |

## Commands

| Command | What it does |
|---|---|
| `/pointsman report` | Your last 30 days. Press 1 to 4 to change tab. To close it, press x or Esc, or send your next message. |
| `/pointsman fresh` | Start a clean chat with a handoff note |
| `/pointsman done` | Mark a task finished when it has no test or commit |
| `/pointsman` | This chat: cost, helpers, limits, what the plugin did |
| `/pointsman pane` | The same, live beside the chat |
| `/pointsman trace` | Why each action did or did not run |

## Settings

Change them in `/config`. Every feature is on by default except `warm_cache`.

- `cheaper_helpers`, `helper_guard`, `fresh_chat`, `warm_cache`, `hour_cache`, `tool_trim`, `status_line`: on or off
- `mode`: `on`, `shadow` (only notes what it would do) or `off`
- `control_percent`: the share of chats it only watches, 10 by default

## Can I trust the numbers?

- **"You could have saved up to"** is worked out from your logs. It is the most you could hope for.
- **"What Pointsman did"** is an estimate.
- **"Proven saving"** is measured. It appears after 20 chats with the plugin on and 20 with it only watching.

## Privacy

Pointsman makes no network requests. Nothing goes to InSummary, to any analytics or error service, or anywhere else.
It runs no programs and calls no MCP servers.
The report ends with one link to pointsman.ai. The plugin only shows it: nothing is sent unless you click it, and then your browser opens the page like any other link. The link tells the site the visit came from the report, nothing more. You can check this yourself: see [Checking the no-network promise](#checking-the-no-network-promise).

**What it keeps, all on your computer:**

- One file per chat in the plugin's data folder (`~/.claude/plugins/data/pointsman*/`): token counts, models, prices, times, helper types and what the plugin did. Chat and folder ids are kept only as salted hashes. Files older than 90 days are deleted.
- `history.json` in the same folder: totals from your chat logs for the report, with chat titles, folder names and log file paths.
- Small values in Claude Code's own plugin store: pause lengths, limit readings, your answers to its questions and the hash salt.

It never stores your prompts, Claude's answers, code or tool output.
To build the report it reads the chat logs Claude Code already keeps on your computer, and never changes them.

**What goes to Claude, and only to Claude on your own account:**

- **Fresh chat:** the handoff note is written on your computer from what the plugin saw (files read and edited, the last test, your last few prompts, the end of Claude's last answer). It becomes the first message of the new chat, as if you had pasted it.
- **Warm cache, only if you turn it on:** just before a big chat's cache expires, it sends one fixed message, `Reply with the single word: ok`, to keep the chat cached. Nothing of yours goes with it beyond the chat Claude already has. It sends at most 4 a chat, and none once any of your usage limits is past 80%. Turn it on with `warm_cache` in `/config`.

### Checking the no-network promise

Two checks hold every version to it:

- `scripts/check-network.sh` asks `claude plugin validate` for every call the plugin makes and fails on any call not on its short allowed list, such as a web request, a program run or an MCP or model call. The keep-warm message is the only exception, allowed from one function. It also fails on any web address in the code, except three it lists exactly: the homepage and repository in `plugin.json`, and the report's link.
- The tests stand in for Claude Code and trap every call that could reach the network. One test runs a busy chat under those traps with the default settings, with everything on, and in shadow mode. Every test that reads what the plugin saved also checks that no trapped call was made.

## Develop

To run your own copy, install it from its folder. Your edits apply after a restart:

```
claude plugin install pointsman --marketplace /path/to/pointsman
```

A login can use the folder or GitHub, not both. If an install fails with "its source doesn't match its extraKnownMarketplaces entry", remove the old source first, then install again.
This also deletes the plugin's saved records and settings in that login:

```
claude plugin marketplace remove pointsman
```

Run `claude plugin validate .`, `claude plugin test .` and `scripts/check-network.sh`. A change that adds a new kind of call fails the last one until you add the call to its allowed list on purpose.
Rules are in `hooks/lib/`, wiring in `hooks/register.tsx`.

Apache 2.0, see `LICENSE`.
