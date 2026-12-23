import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import plugin, { dialect, localize } from '../rtk/index'
import { gitToolsDirectory, installed, releaseBase, update } from '../rtk/lib/install'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

// A test without rtk on PATH must never fetch the real one.
process.env.RTK_DOWNLOAD = '0'
const realPath = process.env.PATH!
const realRtk = Bun.which('rtk')
afterEach(() => {
	process.env.PATH = realPath
	delete process.env.RTK_DISABLED
	delete process.env.RTK_REWRITE_HOST
	delete process.env.RTK_HINT
	process.env.RTK_DOWNLOAD = '0'
	delete process.env.RTK_DOWNLOAD_BASE
})

const tempDir = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'amp-rtk-')))

/** Puts a stand-in `rtk` first on PATH. It records its arguments, directory and environment. */
function fakeRtk(script: string) {
	const dir = tempDir()
	const record = path.join(dir, 'calls')
	writeFileSync(path.join(dir, 'rtk'), `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "$#" "$3" "$PWD" "$RTK_REWRITE_HOST" >> ${record}\n${script}\n`)
	chmodSync(path.join(dir, 'rtk'), 0o755)
	process.env.PATH = `${dir}:/usr/bin:/bin`
	return () => readFileSync(record, 'utf8').trim().split('\n')
}

function load(root: string | null = tempDir(), cache = tempDir()) {
	const handlers: Record<string, Function> = {}
	const commands: Record<string, Function> = {}
	const notices: string[] = []
	const logs: string[] = []
	plugin({
		on: (name: string, handler: Function) => (handlers[name] = handler),
		registerCommand: (name: string, _: unknown, run: Function) => (commands[name] = run),
		logger: { log: (text: string) => logs.push(text) },
		system: { workspaceRoot: root && pathToFileURL(root), cacheDirectory: cache },
		helpers: {
			filePathFromURI: (uri: URL) => uri.pathname,
			// As observed in Amp: `shell_command` has command and workdir, `Bash` has cmd and cwd.
			shellCommandFromToolCall: ({ tool, input }: any) =>
				tool === 'shell_command' && typeof input.command === 'string'
					? { command: input.command, dir: input.workdir }
					: tool === 'Bash' && typeof input.cmd === 'string'
						? { command: input.cmd, dir: input.cwd }
						: null,
		},
	} as any)
	const call = (input: Record<string, unknown>, tool = 'shell_command') =>
		handlers['tool.call']!({ tool, input, toolUseID: 'TU-1', thread: { id: 'T-1' } })
	const status = async () => (await commands.status!({ ui: { notify: async (text: string) => void notices.push(text) } }), notices.at(-1))
	const result = (output: unknown, toolUseID = 'TU-1') =>
		handlers['tool.result']!({ tool: 'shell_command', input: {}, toolUseID, status: 'done', output, thread: { id: 'T-1' } })
	const start = (id = 'T-1') => handlers['agent.start']!({ thread: { id }, message: 'hi', id: 'M-1' })
	return { call, result, start, status, logs, root, cache }
}

test('rewrites the command and keeps every other field', async () => {
	const calls = fakeRtk('echo "rtk $3"')
	const dir = tempDir()
	const p = load()
	expect(await p.call({ command: 'git status', workdir: dir, timeout_ms: 5000 })).toEqual({
		action: 'modify',
		input: { command: 'rtk git status', workdir: dir, timeout_ms: 5000 },
	})
	expect(await p.call({ cmd: 'git log', cwd: dir }, 'Bash')).toEqual({ action: 'modify', input: { cmd: 'rtk git log', cwd: dir } })
	expect(calls()).toEqual([`3|git status|${dir}|`, `3|git log|${dir}|`])
})

test('a rewrite that needs approval elsewhere is still a rewrite', async () => {
	fakeRtk('echo "rtk $3"; exit 3')
	expect((await load().call({ command: 'git push' })).input).toEqual({ command: 'rtk git push' })
})

test('shell syntax is passed as data, never run', async () => {
	const dir = tempDir()
	const calls = fakeRtk('echo "rtk $3"')
	const command = `git log --format='%s' | head -3; touch ${dir}/ran && echo "$(whoami)"`
	await load().call({ command })
	expect(calls()[0]).toStartWith(`3|${command}|`)
	expect(await Bun.file(`${dir}/ran`).exists()).toBe(false)
})

test('without a directory it uses the workspace, then the home directory', async () => {
	const calls = fakeRtk('exit 1')
	const p = load()
	await p.call({ command: 'ls' })
	await load(null).call({ command: 'ls' })
	expect(calls().map((line) => line.split('|')[2])).toEqual([p.root!, realpathSync(homedir())])
})

test('commands run unchanged when rtk has nothing to offer or fails', async () => {
	for (const script of ['exit 1', 'exit 2', 'echo "denied"; exit 2', 'echo "rtk x"; exit 7', 'echo "$3"', 'echo']) {
		fakeRtk(script)
		expect(await load().call({ command: 'git status' }), script).toEqual({ action: 'allow' })
	}
})

test('a slow rtk delays a command by two seconds at most', async () => {
	fakeRtk('sleep 6; echo "rtk x"')
	const begin = Date.now()
	expect(await load().call({ command: 'git status' })).toEqual({ action: 'allow' })
	expect(Date.now() - begin).toBeLessThan(2600)
})

test('other tools, rtk commands and odd inputs are left alone', async () => {
	const calls = fakeRtk('echo "rtk $3"')
	const p = load()
	expect(await p.call({ path: '/x' }, 'Read')).toEqual({ action: 'allow' })
	expect(await p.call({ command: 'rtk git status' })).toEqual({ action: 'allow' })
	expect(await p.call({ command: '   ' })).toEqual({ action: 'allow' })
	expect(await p.call({ command: 42 })).toEqual({ action: 'allow' })
	expect(() => calls()).toThrow()
})

test('RTK_DISABLED=1 turns rewriting off', async () => {
	const calls = fakeRtk('echo "rtk $3"')
	process.env.RTK_DISABLED = '1'
	const p = load()
	expect(await p.call({ command: 'git status' })).toEqual({ action: 'allow' })
	expect(await p.status()).toContain('RTK_DISABLED')
	expect(() => calls()).toThrow()
})

test('RTK_REWRITE_HOST does not reach rtk', async () => {
	const calls = fakeRtk('exit 1')
	process.env.RTK_REWRITE_HOST = 'openclaw'
	await load().call({ command: 'ls' })
	expect(calls()[0]).toEndWith('|')
})

test('a missing rtk is tried once, logged, and reported by status', async () => {
	process.env.PATH = tempDir()
	const p = load()
	expect(await p.call({ command: 'git status' })).toEqual({ action: 'allow' })
	expect(await p.call({ command: 'git status' })).toEqual({ action: 'allow' })
	expect(p.logs).toHaveLength(1)
	expect(await p.status()).toContain('not found')

	// Installed later: status notices, and rewriting starts.
	fakeRtk('echo "rtk $3"')
	expect(await p.status()).toContain('RTK is on')
	expect((await p.call({ command: 'git status' })).action).toBe('modify')
})

test.skipIf(!realRtk)('the installed rtk rewrites and counts', async () => {
	const p = load()
	expect(await p.call({ command: 'cd /tmp && git status' })).toEqual({ action: 'modify', input: { command: 'cd /tmp && rtk git status' } })
	expect(await p.call({ command: 'echo hi' })).toEqual({ action: 'allow' })
	expect(await p.status()).toContain('RTK is on: 1 command(s)')
})

test('the agent is told about rtk once per thread, and only where rtk works', async () => {
	fakeRtk('echo "rtk $3"')
	const p = load()
	const first = await p.start()
	expect(first.message.content).toContain('rtk proxy')
	expect(first.message.display).toBe(false)
	expect(await p.start()).toEqual({})
	expect((await p.start('T-2')).message).toBeDefined()

	process.env.RTK_HINT = '0'
	expect(await load().start()).toEqual({})
	delete process.env.RTK_HINT
	process.env.PATH = tempDir()
	const q = load()
	expect(await q.start()).toEqual({})
	expect(await q.call({ command: 'git status' })).toEqual({ action: 'allow' })
})

test('a missing or relative directory does not switch rewriting off', async () => {
	const calls = fakeRtk('echo "rtk $3"')
	const p = load()
	mkdirSync(path.join(p.root!, 'sub'))
	expect((await p.call({ command: 'git status', workdir: '/no/such/dir' })).action).toBe('modify')
	expect((await p.call({ command: 'git status', workdir: 'sub' })).action).toBe('modify')
	expect(calls().map((line) => line.split('|')[2])).toEqual([realpathSync(homedir()), path.join(p.root!, 'sub')])
	expect(p.logs).toEqual([])
})

test('only the command field is changed when another field has the same text', async () => {
	fakeRtk('echo "rtk $3"')
	expect((await load().call({ description: 'git status', command: 'git status' })).input).toEqual({
		description: 'git status',
		command: 'rtk git status',
	})
})

test('when the shell cannot find rtk, rewriting stops and the agent is told what to rerun', async () => {
	fakeRtk('echo "rtk $3"')
	const p = load()
	// Results of calls that were not rewritten are left alone, whatever they say.
	const failure = { output: '/bin/bash: rtk: command not found\n', exitCode: 127 }
	expect(await p.result(failure, 'TU-other')).toBeUndefined()

	expect((await p.call({ command: 'git status' })).action).toBe('modify')
	expect(await p.result({ output: 'fine', exitCode: 0 })).toBeUndefined()

	expect((await p.call({ command: 'git log -3' })).action).toBe('modify')
	const changed = await p.result(failure)
	expect(changed.status).toBe('done')
	expect(changed.output.exitCode).toBe(127)
	expect(changed.output.output).toContain('Run the original command again: git log -3')
	expect(await p.call({ command: 'git status' })).toEqual({ action: 'allow' })
	expect(await p.status()).toContain('could not run rtk')
})

test('a program rtk cannot find stops rewriting for that kind of command only', async () => {
	fakeRtk(`printf '%s\\n' "$3" | sed -E 's/(^|&& )(ls|git)/\\1rtk \\2/g'`)
	const p = load()
	const failure = "rtk: Binary 'ls' not found on PATH\n"

	expect((await p.call({ command: 'ls -la' })).input).toEqual({ command: 'rtk ls -la' })
	// PowerShell's exit code for this is not known, so the text alone decides.
	const changed = await p.result({ output: failure, exitCode: 1 })
	expect(changed.output.exitCode).toBe(1)
	expect(changed.output.output).toStartWith(failure)
	expect(changed.output.output).toContain('Run the original command again: ls -la')
	expect(p.logs).toEqual(['rtk cannot find the program ls, so commands that need it run unchanged'])

	expect(await p.call({ command: 'ls' })).toEqual({ action: 'allow' })
	expect(await p.call({ command: 'cd src && ls' })).toEqual({ action: 'allow' })
	expect((await p.call({ command: 'git status' })).input).toEqual({ command: 'rtk git status' })
	expect(await p.status()).toContain('Left unchanged, because the program is not installed: ls.')
})

test('a missing program under another name, or a result that is plain text', async () => {
	fakeRtk('echo "rtk grep $3"')
	const p = load()
	await p.call({ command: 'needle' })
	const changed = await p.result("Binary 'rg' not found on PATH")
	expect(changed.output).toContain('Run the original command again: needle')
	expect(await p.call({ command: 'other' })).toEqual({ action: 'allow' })
})

test('output that only mentions a missing program elsewhere is not a failed rewrite', async () => {
	fakeRtk('echo "rtk $3"')
	const p = load()
	expect(await p.result({ output: "Binary 'ls' not found on PATH", exitCode: 1 }, 'TU-other')).toBeUndefined()
	await p.call({ command: 'ls' })
	expect(await p.result({ output: "Binary 'ls' not found on PATH", exitCode: 0 })).toBeUndefined()
	expect((await p.call({ command: 'ls' })).input).toEqual({ command: 'rtk ls' })
})

test('the path of an rtk that is not on PATH, and Git\'s tools on Windows, travel in the command', () => {
	const GIT = 'C:\\Program Files\\Git\\usr\\bin'
	expect(localize('rtk git status', 'rtk', null, 'posix')).toBe('rtk git status')
	// A plain path needs no quoting, in any shell.
	expect(localize('cd src && rtk ls; rtk git log | rtk grep x', '/c/rtk-1.4.0/rtk', null, 'posix')).toBe('cd src && /c/rtk-1.4.0/rtk ls; /c/rtk-1.4.0/rtk git log | /c/rtk-1.4.0/rtk grep x')
	expect(localize('rtk ls', 'C:\\Users\\me\\rtk-1.4.0\\rtk.exe', null, 'powershell')).toBe('C:\\Users\\me\\rtk-1.4.0\\rtk.exe ls')
	expect(localize('rtk ls', 'C:\\Users\\me\\rtk-1.4.0\\rtk.exe', null, 'cmd')).toBe('C:\\Users\\me\\rtk-1.4.0\\rtk.exe ls')
	// An unusual one is quoted the way that shell wants.
	expect(localize('rtk ls; rtk git status', "/c a/it's/rtk", null, 'posix')).toBe("'/c a/it'\\''s/rtk' ls; '/c a/it'\\''s/rtk' git status")
	expect(localize('rtk ls; rtk git status', "C:\\a b\\it's\\rtk.exe", null, 'powershell')).toBe("& 'C:\\a b\\it''s\\rtk.exe' ls; & 'C:\\a b\\it''s\\rtk.exe' git status")
	expect(localize('rtk ls', 'C:\\a b\\rtk.exe', null, 'cmd')).toBe('"C:\\a b\\rtk.exe" ls')
	// Words that only contain rtk, and rtk as an argument, are left alone.
	expect(localize('echo rtk x; myrtk ls; rtk-old ls', '/x/rtk', null, 'posix')).toBe('echo rtk x; myrtk ls; rtk-old ls')

	expect(localize('rtk ls', 'rtk', GIT, 'powershell')).toBe(`if (-not $env:PATH.Contains('${GIT}')) { $env:PATH += ';${GIT}' }; rtk ls`)
	expect(localize('rtk ls', 'rtk', GIT, 'cmd')).toBe(`set "PATH=%PATH%;${GIT}" & rtk ls`)
	expect(localize('rtk ls', 'rtk', GIT, 'posix')).toBe('rtk ls')
})

test('the shell is PowerShell on Windows unless SHELL says otherwise', () => {
	expect(dialect({ SHELL: '/bin/zsh' }, false)).toBe('posix')
	expect(dialect({}, true)).toBe('powershell')
	expect(dialect({ SHELL: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' }, true)).toBe('powershell')
	// As observed: OpenSSH for Windows sets this, and Amp then runs commands in cmd.exe.
	expect(dialect({ SHELL: 'c:\\windows\\system32\\cmd.exe' }, true)).toBe('cmd')
	expect(dialect({ SHELL: '/usr/bin/bash' }, true)).toBe('posix')
	expect(dialect({ SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' }, true)).toBe('posix')
})

/** A stand-in for one rtk release: `checksums.txt` and the archive for this test's file name. */
function fakeRelease(version: string, options: { wrongSum?: boolean; broken?: boolean } = {}) {
	const dir = tempDir()
	writeFileSync(path.join(dir, 'rtk'), options.broken ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\n[ "$1" = --version ] && echo "rtk ${version}" && exit 0\necho "rtk $3"\n`)
	chmodSync(path.join(dir, 'rtk'), 0o755)
	execFileSync('tar', ['-czf', path.join(dir, 'rtk.tar.gz'), '-C', dir, 'rtk'])
	const bytes = readFileSync(path.join(dir, 'rtk.tar.gz'))
	const real = createHash('sha256').update(bytes).digest('hex')
	const listed = options.wrongSum ? real.replace(/^./, (c) => (c === '0' ? '1' : '0')) : real
	const sums = `${'a'.repeat(64)}  other.zip\n${listed}  rtk.tar.gz\n`
	const requests: string[] = []
	const server = Bun.serve({
		port: 0,
		fetch: (request) => {
			const name = new URL(request.url).pathname.slice(1)
			requests.push(name)
			return name === 'checksums.txt' ? new Response(sums) : name === 'rtk.tar.gz' ? new Response(bytes) : new Response('', { status: 404 })
		},
	})
	return { base: `http://localhost:${server.port}/`, requests, stop: () => server.stop(true) }
}

test('the plugin\'s own rtk follows the newest release, checked by the release\'s checksums', async () => {
	const cache = tempDir()
	const DAY = 24 * 60 * 60 * 1000
	const one = fakeRelease('9.9.1')
	const two = fakeRelease('9.9.2')
	try {
		expect(installed(cache)).toBeNull()
		const first = await update(cache, { base: one.base, file: 'rtk.tar.gz', now: 1000 })
		expect(first).toMatchObject({ version: '9.9.1', changed: true })
		expect(execFileSync(first.path, ['--version'], { encoding: 'utf8' })).toBe('rtk 9.9.1\n')
		expect(installed(cache, 2000)).toEqual({ path: first.path, version: '9.9.1', stale: false })
		expect(installed(cache, 1000 + DAY)!.stale).toBe(true)

		// The same release again: only the checksums are fetched, and the day starts over.
		one.requests.length = 0
		expect(await update(cache, { base: one.base, file: 'rtk.tar.gz', now: 5000 + DAY })).toMatchObject({ path: first.path, changed: false })
		expect(one.requests).toEqual(['checksums.txt'])
		expect(installed(cache, 6000 + DAY)!.stale).toBe(false)

		const second = await update(cache, { base: two.base, file: 'rtk.tar.gz' })
		expect(second).toMatchObject({ version: '9.9.2', changed: true })
		expect(second.path).not.toBe(first.path)
		expect(installed(cache)!.path).toBe(second.path)
		// The copy it replaced stays for sessions that still run it. Older ones go.
		expect(existsSync(first.path)).toBe(true)
		await update(cache, { base: fakeReleaseOnce('9.9.3'), file: 'rtk.tar.gz' })
		expect(existsSync(first.path)).toBe(false)
		expect(existsSync(second.path)).toBe(true)
	} finally {
		one.stop()
		two.stop()
		for (const stop of stops.splice(0)) stop()
	}
})
const stops: (() => void)[] = []
function fakeReleaseOnce(version: string) {
	const release = fakeRelease(version)
	stops.push(release.stop)
	return release.base
}

test('a download that does not match, does not run or is not listed changes nothing', async () => {
	const cache = tempDir()
	const good = fakeRelease('9.9.1')
	const wrong = fakeRelease('9.9.2', { wrongSum: true })
	const broken = fakeRelease('9.9.3', { broken: true })
	try {
		const first = await update(cache, { base: good.base, file: 'rtk.tar.gz' })
		expect(update(cache, { base: wrong.base, file: 'rtk.tar.gz' })).rejects.toThrow('does not match the SHA-256')
		expect(update(cache, { base: broken.base, file: 'rtk.tar.gz' })).rejects.toThrow('does not run')
		expect(update(cache, { base: good.base, file: 'unlisted.tar.gz' })).rejects.toThrow('no checksum')
		expect(update(cache, { base: `${good.base}nowhere/`, file: 'rtk.tar.gz' })).rejects.toThrow('404')
		await Bun.sleep(500)
		expect(installed(cache)!.path).toBe(first.path)
		expect(readdirSync(cache).sort()).toEqual(['current.json', path.basename(path.dirname(first.path))].sort())
	} finally {
		good.stop()
		wrong.stop()
		broken.stop()
	}
})

test('releases come from the newest one unless a version is named', () => {
	expect(releaseBase()).toBe('https://github.com/rtk-ai/rtk/releases/latest/download')
	expect(releaseBase(' v1.4.0 ')).toBe('https://github.com/rtk-ai/rtk/releases/download/v1.4.0')
	expect(() => releaseBase('../../x')).toThrow('not a version')
})

test('without rtk on PATH, the plugin uses its own copy by its full path', async () => {
	const cache = tempDir()
	const release = fakeRelease('9.9.1')
	const own = (await update(cache, { base: release.base, file: 'rtk.tar.gz' })).path
	release.stop()
	process.env.PATH = '/usr/bin:/bin'
	const p = load(tempDir(), cache)
	expect((await p.call({ command: 'git status' })).input).toEqual({ command: `${own} git status` })
	// The agent's own rtk commands need the path too.
	expect((await p.call({ command: 'rtk proxy git log' })).input).toEqual({ command: `${own} proxy git log` })
	expect(await p.status()).toContain("Using the plugin's own rtk 9.9.1")

	// A shell that cannot run it turns rewriting off.
	await p.call({ command: 'git status' })
	const changed = await p.result({ output: `sh: ${own}: Permission denied`, exitCode: 126 })
	expect(changed.output.output).toContain('Run the original command again: git status')
	expect(await p.call({ command: 'git status' })).toEqual({ action: 'allow' })
})

test('without rtk anywhere and downloads off, commands run unchanged', async () => {
	process.env.PATH = '/usr/bin:/bin'
	const p = load()
	expect(await p.call({ command: 'git status' })).toEqual({ action: 'allow' })
	expect(await p.status()).toContain('RTK_DOWNLOAD=0')
})

test('a failed download is logged once and never holds up a command', async () => {
	const release = fakeRelease('9.9.1')
	try {
		process.env.PATH = '/usr/bin:/bin'
		process.env.RTK_DOWNLOAD = '1'
		// This stand-in lists no file under the real name for this system.
		process.env.RTK_DOWNLOAD_BASE = release.base
		const p = load()
		const begin = Date.now()
		expect(await p.call({ command: 'git status' })).toEqual({ action: 'allow' })
		expect(Date.now() - begin).toBeLessThan(500)
		for (let i = 0; i < 50 && !p.logs.length; i++) await Bun.sleep(100)
		expect(p.logs).toEqual(['rtk is not installed here and could not be downloaded: the release lists no checksum for this system'])
		expect(await p.status()).toContain('could not be downloaded')
	} finally {
		release.stop()
	}
})

test('Git\'s Unix tools are borrowed on Windows only when PATH lacks them', () => {
	const files = new Set(['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\usr\\bin\\ls.exe', 'D:\\tools\\ls.exe'])
	const exists = (file: string) => files.has(file)
	const PATH = 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd'
	expect(gitToolsDirectory({ PATH }, exists, true)).toBe('C:\\Program Files\\Git\\usr\\bin')
	// Found through the usual install directory when git itself is not on PATH.
	expect(gitToolsDirectory({ Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' }, exists, true)).toBe('C:\\Program Files\\Git\\usr\\bin')
	expect(gitToolsDirectory({ PATH: `${PATH};D:\\tools` }, exists, true)).toBeNull()
	expect(gitToolsDirectory({ PATH: 'C:\\Windows\\System32' }, exists, true)).toBeNull()
	expect(gitToolsDirectory({ PATH }, exists, false)).toBeNull()
})
