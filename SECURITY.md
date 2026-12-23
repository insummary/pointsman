# Security

## Reporting a problem

Please report security problems privately, through GitHub:
go to the [Security tab](https://github.com/insummary/pointsman/security) and choose **Report a vulnerability**.
Don't open a public issue for them.

We reply within 5 working days, and tell you what we will do and when.
We credit you in the release notes when the fix ships, unless you ask us not to.

## What counts

Anything that breaks a promise the [README](README.md#privacy) makes, for example:

- The plugin sends anything off your computer, other than Warm cache's one fixed message to Claude when you have turned it on.
- It stores your prompts, Claude's answers, code or tool output, or keeps chat or folder ids unhashed.
- It reads or changes files outside Claude Code's chat logs, its own data folder and the settings it asks you about.
- It approves, blocks or changes a tool call. (Cheaper helpers sets the model a new helper starts on, and only as the README describes.)
- A handoff note or report lets text from a chat run as instructions or code where it should not.
- `scripts/check-network.sh` or the network tests can be passed by code that makes a network call.

## Supported versions

Only the latest release gets fixes. Update with `claude plugin update pointsman@pointsman`.
