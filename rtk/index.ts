import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { PluginAPI } from '@ampcode/plugin'

export const description = 'Runs shell commands through RTK, so their output reaches the model compressed.'

const TIMEOUT_MS = 2000

/** Without this the agent takes compressed output for a fault, and cannot ask for the original. */
const HINT = `<rtk>
Shell commands such as git, ls, grep and test runners run through rtk here, which compresses their output to save tokens. Compact, non-standard output from them is expected. When you need a command's complete output, run it as \`rtk proxy <command>\`.
</rtk>`

interface Answer {
	/** Exit code of `rtk rewrite`, or null when rtk could not be run. */
	code: number | null
	stdout: string
	missing: boolean
}

/**
 * Asks rtk how to run a command. All rewrite rules live in rtk: this plugin has no command list.
 * The command travels as one argument and is never run here.
 */
function rewrite(command: string, cwd: string): Promise<Answer> {
	// RTK_REWRITE_HOST relaxes rtk's approval checks. It is meant for one host only.
	const { RTK_REWRITE_HOST: _, ...env } = process.env
	return new Promise((resolve) => {
		const child = execFile('rtk', ['rewrite', '--', command], { cwd, env, encoding: 'utf8' }, (error, stdout) => {
			clearTimeout(timer)
			const code = !error ? 0 : typeof error.code === 'number' ? error.code : null
			resolve({ code, stdout: String(stdout ?? '').trim(), missing: error?.code === 'ENOENT' })
		})
		// execFile's own timeout waits for the output pipes, which a grandchild can hold open.
		const timer = setTimeout(() => {
			resolve({ code: null, stdout: '', missing: false })
			child.kill('SIGKILL')
		}, TIMEOUT_MS)
	})
}

export default function rtk(amp: PluginAPI) {
	const disabled = process.env.RTK_DISABLED === '1'
	let missing = false
	let rewritten = 0
	/** Set when the shell that runs commands cannot find rtk, although this process can. */
	let unreachable = false
	/** Rewritten calls still running, with the command as the agent wrote it. */
	const running = new Map<string, string>()
	const hinted = new Set<string>()
	let available: Promise<boolean> | null = null

	/** Whether this rtk can rewrite, checked once. */
	const isAvailable = () =>
		(available ??= rewrite('git status', homedir()).then((probe) => {
			if (probe.missing) missing = true
			return probe.stdout === 'rtk git status'
		}))

	/** The plugin's own directory is the process's working directory, so it is never the default. */
	function workingDirectory(dir: string | undefined): string {
		const root = amp.system.workspaceRoot
		const base = root ? amp.helpers.filePathFromURI(root) : homedir()
		const wanted = dir ? path.resolve(base, dir) : base
		// A directory that does not exist makes the spawn fail the same way a missing rtk does.
		try {
			if (statSync(wanted).isDirectory()) return wanted
		} catch {}
		return homedir()
	}

	// Once per thread, and only where rtk works.
	amp.on('agent.start', async (event) => {
		if (disabled || process.env.RTK_HINT === '0' || hinted.has(event.thread.id) || !(await isAvailable())) return {}
		if (hinted.size >= 500) hinted.clear()
		hinted.add(event.thread.id)
		return { message: { content: HINT, display: false } }
	})

	amp.on('tool.call', async (event) => {
		if (disabled || missing || unreachable) return { action: 'allow' }
		try {
			const shell = amp.helpers.shellCommandFromToolCall(event)
			if (!shell?.command.trim() || /^\s*rtk\s/.test(shell.command)) return { action: 'allow' }
			const command = shell.command
			// The command field is named differently in each shell tool.
			const key = ['command', 'cmd', ...Object.keys(event.input)].find((name) => event.input[name] === command)
			if (!key) return { action: 'allow' }

			const answer = await rewrite(command, workingDirectory(shell.dir))
			if (answer.missing) {
				missing = true
				amp.logger.log('rtk is not installed here, so commands run unchanged')
			}
			// 0 and 3 both carry a rewrite. They differ in whether rtk would also approve the
			// command, and Amp has no approval step to skip.
			if ((answer.code === 0 || answer.code === 3) && answer.stdout && answer.stdout !== command) {
				rewritten++
				if (running.size >= 200) running.clear()
				running.set(event.toolUseID, command)
				return { action: 'modify', input: { ...event.input, [key]: answer.stdout } }
			}
		} catch {
			// A broken rtk must never stop a command from running.
		}
		return { action: 'allow' }
	})

	/**
	 * The shell that runs commands can have another PATH than this process. A rewritten command
	 * then fails with "rtk: command not found", and would keep failing on every retry.
	 */
	amp.on('tool.result', async (event) => {
		const original = running.get(event.toolUseID)
		if (original === undefined) return
		running.delete(event.toolUseID)
		const output = event.output as { output?: unknown; exitCode?: unknown } | undefined
		if (output?.exitCode !== 127 || typeof output.output !== 'string' || !/\brtk: (?:command )?not found/.test(output.output)) return
		unreachable = true
		amp.logger.log('the shell cannot find rtk, so rewriting is off for this session')
		const note = `[RTK plugin] This command was run through rtk, which the shell could not find. The plugin has stopped doing that. Run the original command again: ${original}`
		return { status: 'done', output: { ...output, output: `${output.output}\n${note}` } }
	})

	amp.registerCommand(
		'status',
		{ title: 'Status', category: 'RTK', description: 'Show whether shell commands are being rewritten' },
		async (ctx) => {
			if (disabled) return ctx.ui.notify('RTK is off: RTK_DISABLED=1 is set')
			available = null
			missing = false
			const works = await isAvailable()
			if (missing) return ctx.ui.notify('RTK is off: the rtk command was not found on PATH')
			if (!works) return ctx.ui.notify('RTK is off: this rtk has no working `rtk rewrite`')
			if (unreachable) return ctx.ui.notify('RTK is off: the shell that runs commands cannot find rtk on its PATH')
			await ctx.ui.notify(`RTK is on: ${rewritten} command(s) rewritten in this session. Run \`rtk gain\` for savings.`)
		},
	)
}
