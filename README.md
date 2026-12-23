# RTK for Amp

An unofficial plugin: it is not made or endorsed by RTK or Amp.

[RTK](https://github.com/rtk-ai/rtk) compresses the output of shell commands before it reaches the model. This plugin makes Amp use it without being asked: `git status` runs as `rtk git status`, and so on.

All rewrite rules live in `rtk rewrite`. The plugin has no command list of its own, so it supports whatever your rtk supports.

RTK has an open pull request for built-in Amp support ([rtk-ai/rtk#4597](https://github.com/rtk-ai/rtk/pull/4597)). Once `rtk init --agent amp` ships, prefer that.

## What it does

- **Rewrites shell commands.** Before Amp runs a `shell_command` or `Bash` call, the plugin asks `rtk rewrite` for the rtk form and swaps it in. Other inputs, such as the working directory and timeout, are kept.
- **Tells the agent once per thread.** Compressed output looks wrong to an agent that does not expect it, so the first prompt of a thread carries a short hidden note that also names `rtk proxy <command>` for complete output.
- **Never blocks a command by failing.** A missing rtk, an error, a timeout over two seconds or an unsupported command all mean the command runs as written.
- **Notices an unusable rtk.** If the shell that runs commands cannot find rtk, the first failure turns rewriting off for the session and tells the agent to run the command again.
- **Command:** `RTK: Status` shows whether rewriting is on.

## Install

Copy the `rtk/` directory into one of these:

- `~/.config/amp/plugins/`, to use it on this machine.
- A project's `.amp/plugins/`, to use it in that project.
- Your personal plugins (`amp clone user-plugins`), to load it everywhere you log in, orbs included.

That is all. The plugin uses the rtk on PATH (0.25 or later, which added `rtk rewrite`). Where there is none, it downloads the newest rtk from the rtk-ai/rtk GitHub releases into Amp's cache directory for this plugin and runs that copy by its full path. Once a day it compares that copy with the newest release and replaces it when there is a newer one. Nothing is installed system-wide, and commands never wait for a download.

Each download is checked against the SHA-256 in the release's own `checksums.txt`, and must start before it replaces a copy that works. That catches a damaged or swapped file, not a release that is itself bad: following the newest release means trusting whoever can publish one. Set `RTK_DOWNLOAD_VERSION` to stay on one version, or `RTK_DOWNLOAD=0` to install rtk yourself.

On Windows, rtk needs `ls`, `grep` and `head` as programs. When PATH lacks them and Git for Windows is installed, the plugin adds Git's `usr\bin` to PATH inside each rewritten command. The system PATH is not changed.

## Settings

| Variable | Effect |
| --- | --- |
| `RTK_DISABLED=1` | Turns rewriting off. As a prefix on one command (`RTK_DISABLED=1 git status`) it applies to that command only. |
| `RTK_HINT=0` | Leaves out the note to the agent. |
| `RTK_DOWNLOAD=0` | Never downloads rtk. Without an rtk on PATH the plugin then uses the copy it already has, or does nothing. |
| `RTK_DOWNLOAD_VERSION` | A version such as `1.4.0`: the plugin's own copy stays on it. |
| `RTK_DOWNLOAD_BASE` | Another server that holds one release's `checksums.txt` and files, for networks that cannot reach GitHub. |

## Limits

- Amp does not ask for approval before running tools, so rtk's distinction between rewrites it would approve and rewrites that need approval is ignored.
- If another plugin checks shell commands in `tool.call`, it may see either the original or the rewritten command. Amp does not document the order.
- The note reaches the main agent only. A subagent's commands are rewritten too, but it is not told.
- rtk reads Claude Code's permission rules when it judges a command. They can keep a command from being rewritten; they never stop it from running.
- rtk rewrites commands for a POSIX shell. In PowerShell, native commands such as `Get-ChildItem` and `Select-String` are not rewritten, so their output is not compressed. On Windows the plugin writes for PowerShell, which Amp uses by default, or for `cmd.exe` or bash when the `SHELL` variable names one (OpenSSH sets it to `cmd.exe`). A rewritten command there can start with a statement that adds Git's tools to PATH. If a shell cannot run what the plugin wrote, or rtk reports that a program it wraps is not installed, the plugin tells the agent to run the original command and stops for the rest of the session.

## Develop

`bun install`, then `bun test` and `bunx tsc --noEmit`.

## License

MIT. See `LICENSE`.
