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

Install rtk (0.25 or later, which added `rtk rewrite`) where Amp runs its shell commands, and check that `rtk rewrite -- "git status"` prints `rtk git status`.

Then copy the `rtk/` directory into one of these:

- `~/.config/amp/plugins/`, to use it on this machine.
- A project's `.amp/plugins/`, to use it in that project.
- Your personal plugins (`amp clone user-plugins`), to load it everywhere, orbs included. An orb only rewrites commands if rtk is installed in its image; without rtk the plugin does nothing.

## Settings

| Variable | Effect |
| --- | --- |
| `RTK_DISABLED=1` | Turns rewriting off. As a prefix on one command (`RTK_DISABLED=1 git status`) it applies to that command only. |
| `RTK_HINT=0` | Leaves out the note to the agent. |

## Limits

- Amp does not ask for approval before running tools, so rtk's distinction between rewrites it would approve and rewrites that need approval is ignored.
- If another plugin checks shell commands in `tool.call`, it may see either the original or the rewritten command. Amp does not document the order.
- The note reaches the main agent only. A subagent's commands are rewritten too, but it is not told.
- rtk reads Claude Code's permission rules when it judges a command. They can keep a command from being rewritten; they never stop it from running.

## Develop

`bun install`, then `bun test` and `bunx tsc --noEmit`.

## License

MIT. See `LICENSE`.
