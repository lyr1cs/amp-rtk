import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { PluginAPI } from '@ampcode/plugin'
import { gitToolsDirectory, installed, releaseBase, update } from './lib/install'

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
function rewrite(bin: string, command: string, cwd: string): Promise<Answer> {
	// RTK_REWRITE_HOST relaxes rtk's approval checks. It is meant for one host only.
	const { RTK_REWRITE_HOST: _, ...env } = process.env
	return new Promise((resolve) => {
		const child = execFile(bin, ['rewrite', '--', command], { cwd, env, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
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

/** `rtk` wherever a command can start: at the beginning, and after `;`, `&`, `|`, `(` and `$(`. */
const RTK_WORD = /(^|[;&|(])(\s*)rtk(?=\s)/g

export type Dialect = 'posix' | 'powershell' | 'cmd'

/**
 * The syntax of the shell that runs commands. Amp gives a plugin no way to ask. On Windows it
 * runs PowerShell, unless SHELL names another shell: OpenSSH sets it to cmd.exe, Git Bash to bash.
 */
export function dialect(env: Record<string, string | undefined>, windows = process.platform === 'win32'): Dialect {
	if (!windows) return 'posix'
	const shell = (env.SHELL ?? '').toLowerCase().replace(/\.exe$/, '')
	if (/(^|[\\/])cmd$/.test(shell)) return 'cmd'
	if (/(^|[\\/])(ba|z|da|k|fi)?sh$/.test(shell)) return 'posix'
	return 'powershell'
}

/**
 * The plugin can change a command but not the environment of the shell that runs it. So what that
 * shell lacks travels in the command: the full path of an rtk that is not on PATH, and on Windows
 * the directory of Git's Unix tools, which is added to PATH for that command.
 */
export function localize(command: string, bin: string, tools: string | null, shell: Dialect): string {
	// A plain path is a command in every shell. Only an unusual one needs that shell's quoting.
	const quoted = /^[\w\\/:.~-]+$/.test(bin)
		? bin
		: shell === 'powershell'
			? `& '${bin.replace(/'/g, "''")}'`
			: shell === 'cmd'
				? `"${bin}"`
				: `'${bin.replace(/'/g, `'\\''`)}'`
	const withPath = bin === 'rtk' ? command : command.replace(RTK_WORD, (_, before: string, space: string) => `${before}${space}${quoted}`)
	if (!tools || shell === 'posix') return withPath
	if (shell === 'cmd') return `set "PATH=%PATH%;${tools}" & ${withPath}`
	const dir = tools.replace(/'/g, "''")
	// The test keeps PATH from growing in a shell that outlives one command.
	return `if (-not $env:PATH.Contains('${dir}')) { $env:PATH += ';${dir}' }; ${withPath}`
}

/** What a shell prints when it is handed another shell's syntax, or cannot start the rtk it was given. */
const NOT_UNDERSTOOD =
	/syntax error near unexpected token|was unexpected at this time|The term '[^']*rtk(?:\.exe)?' is not recognized|ampersand \(&\) character is not allowed|is not a valid statement separator/

/** Whether PATH holds a program of this name, without starting anything. */
function onPath(name: string): boolean {
	const windows = process.platform === 'win32'
	const endings = windows ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : ['']
	return (process.env.PATH ?? process.env.Path ?? '')
		.split(path.delimiter)
		.filter(Boolean)
		.some((dir) => endings.some((ending) => existsSync(path.join(dir, name + ending))))
}

/** The rtk subcommands a rewritten command uses: `rtk ls -la && rtk git status` gives ls and git. */
function subcommands(command: string): string[] {
	return [...command.matchAll(/(?:^|[\s;&|(])rtk\s+([\w-]+)/g)].map((match) => match[1]!)
}

export default function rtk(amp: PluginAPI) {
	const disabled = process.env.RTK_DISABLED === '1'
	const cache = amp.system.cacheDirectory ?? path.join(homedir(), '.cache', 'amp-rtk')
	/** `rtk` when the shell finds it on PATH itself, otherwise the path of the plugin's own copy. */
	let bin = 'rtk'
	const tools = gitToolsDirectory(process.env)
	const shell = dialect(process.env)
	let missing = false
	/** Why the plugin's own copy could not be fetched, for the status command. */
	let installProblem: string | null = null
	let ownVersion = ''
	let count = 0
	/** Set when the shell that runs commands cannot find rtk, although this process can. */
	let unreachable = false
	/**
	 * rtk subcommands that failed here because the program they wrap is not installed. In PowerShell
	 * `ls` is an alias with no `ls` program behind it, so `rtk ls` breaks a command that worked.
	 */
	const broken = new Set<string>()
	/** Rewritten calls still running, with the command as the agent wrote it and as rtk rewrote it. */
	const running = new Map<string, { original: string; rewritten: string; adapted: boolean }>()
	const hinted = new Set<string>()
	let available: Promise<boolean> | null = null

	/**
	 * Finds an rtk to use: the one on PATH, then the plugin's own copy. That copy is downloaded the
	 * first time and compared with the newest release once a day, both in the background: a command
	 * never waits for a download.
	 */
	function locate(): void {
		if (disabled || onPath('rtk')) return
		const own = installed(cache)
		if (own) {
			bin = own.path
			ownVersion = own.version
		} else {
			missing = true
		}
		if (process.env.RTK_DOWNLOAD === '0') {
			if (!own) amp.logger.log('rtk is not installed here, so commands run unchanged')
			return
		}
		if (own && !own.stale) return
		void Promise.resolve()
			.then(() => update(cache, { base: process.env.RTK_DOWNLOAD_BASE || releaseBase(process.env.RTK_DOWNLOAD_VERSION) }))
			.then(
				(copy) => {
					if (!copy.changed) return
					bin = copy.path
					ownVersion = copy.version
					missing = false
					available = null
					amp.logger.log(own ? `this plugin's rtk was updated from ${own.version} to ${copy.version}` : `rtk was not installed here, so rtk ${copy.version} was downloaded for this plugin`)
				},
				(error) => {
					// A copy that works stays in use when the check for a newer one fails.
					installProblem = error instanceof Error ? error.message : 'unknown error'
					amp.logger.log(own ? `could not check for a newer rtk: ${installProblem}` : `rtk is not installed here and could not be downloaded: ${installProblem}`)
				},
			)
	}
	locate()

	/** Whether this rtk can rewrite, checked once. */
	const isAvailable = () =>
		(available ??= rewrite(bin, 'git status', homedir()).then((probe) => {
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
			const call = amp.helpers.shellCommandFromToolCall(event)
			if (!call?.command.trim()) return { action: 'allow' }
			const command = call.command
			// The command field is named differently in each shell tool.
			const key = ['command', 'cmd', ...Object.keys(event.input)].find((name) => event.input[name] === command)
			if (!key) return { action: 'allow' }
			const send = (rewritten: string, tracked: boolean) => {
				const adapted = localize(rewritten, bin, tools, shell)
				if (adapted === command) return { action: 'allow' as const }
				if (tracked) {
					count++
					if (running.size >= 200) running.clear()
					running.set(event.toolUseID, { original: command, rewritten, adapted: adapted !== rewritten })
				}
				return { action: 'modify' as const, input: { ...event.input, [key]: adapted } }
			}
			// The agent's own rtk commands, such as `rtk proxy`, need the same help to run.
			if (/^\s*rtk\s/.test(command)) return send(command, false)

			const answer = await rewrite(bin, command, workingDirectory(call.dir))
			if (answer.missing) {
				missing = true
				amp.logger.log('rtk is not installed here, so commands run unchanged')
			}
			// 0 and 3 both carry a rewrite. They differ in whether rtk would also approve the
			// command, and Amp has no approval step to skip.
			if ((answer.code === 0 || answer.code === 3) && answer.stdout && answer.stdout !== command) {
				if (subcommands(answer.stdout).some((name) => broken.has(name))) return { action: 'allow' }
				return send(answer.stdout, true)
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
		const call = running.get(event.toolUseID)
		if (call === undefined) return
		running.delete(event.toolUseID)
		// The result is an object with the text and the exit code, or the text alone.
		const output = event.output as { output?: unknown; exitCode?: unknown } | string | undefined
		const text = typeof output === 'string' ? output : output?.output
		if (typeof text !== 'string') return
		const withNote = (note: string) => {
			const noted = `${text}\n[RTK plugin] ${note} Run the original command again: ${call.original}`
			return { status: 'done' as const, output: typeof output === 'string' ? noted : { ...output, output: noted } }
		}

		if (typeof output !== 'string' && output?.exitCode === 127 && /\brtk: (?:command )?not found/.test(text)) {
			unreachable = true
			amp.logger.log('the shell cannot find rtk, so rewriting is off for this session')
			return withNote('This command was run through rtk, which the shell could not find. The plugin has stopped doing that.')
		}

		// The path or the PowerShell line this plugin added did not work in this shell.
		const code = typeof output === 'string' ? undefined : output?.exitCode
		if (call.adapted && code !== 0 && (code === 126 || code === 127 || NOT_UNDERSTOOD.test(text))) {
			unreachable = true
			amp.logger.log('the shell could not run the command as this plugin wrote it, so rewriting is off for this session')
			return withNote('This command was changed by the RTK plugin in a way this shell could not run. The plugin has stopped doing that.')
		}

		// rtk's own message, so it reads the same in every shell.
		// A command that succeeded only printed this text, for instance from a file.
		if (typeof output !== 'string' && output?.exitCode === 0) return
		const program = text.match(/Binary '([^'\s]+)' not found on PATH/)?.[1]
		if (program) {
			const used = subcommands(call.rewritten)
			// rtk can wrap a program under another name. Then every subcommand of this call is suspect.
			for (const name of used.includes(program) ? [program] : used) broken.add(name)
			amp.logger.log(`rtk cannot find the program ${program}, so commands that need it run unchanged`)
			return withNote(`This command was run through rtk, which needs a program named ${program} that is not installed here. The plugin has stopped doing that for this kind of command.`)
		}
	})

	amp.registerCommand(
		'status',
		{ title: 'Status', category: 'RTK', description: 'Show whether shell commands are being rewritten' },
		async (ctx) => {
			if (disabled) return ctx.ui.notify('RTK is off: RTK_DISABLED=1 is set')
			available = null
			if (bin !== 'rtk' || !installProblem) missing = false
			const works = !missing && (await isAvailable())
			if (missing) {
				const why = installProblem ? ` and could not be downloaded (${installProblem})` : process.env.RTK_DOWNLOAD === '0' ? ' and RTK_DOWNLOAD=0 is set' : ', it is being downloaded'
				return ctx.ui.notify(`RTK is off: the rtk command was not found on PATH${why}`)
			}
			if (!works) return ctx.ui.notify('RTK is off: this rtk has no working `rtk rewrite`')
			if (unreachable) return ctx.ui.notify('RTK is off: the shell that runs commands could not run rtk')
			const own = bin === 'rtk' ? '' : ` Using the plugin's own rtk ${ownVersion}, checked against the newest release once a day.`
			const borrowed = tools && shell !== 'posix' ? ` Unix tools come from ${tools}. Commands are written for ${shell === 'cmd' ? 'cmd.exe' : 'PowerShell'}.` : ''
			const skipped = broken.size ? ` Left unchanged, because the program is not installed: ${[...broken].join(', ')}.` : ''
			await ctx.ui.notify(`RTK is on: ${count} command(s) rewritten in this session.${own}${borrowed}${skipped} Run \`rtk gain\` for savings.`)
		},
	)
}
