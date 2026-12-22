import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import plugin from '../rtk/index'

const realPath = process.env.PATH!
const realRtk = Bun.which('rtk')
afterEach(() => {
	process.env.PATH = realPath
	delete process.env.RTK_DISABLED
	delete process.env.RTK_REWRITE_HOST
	delete process.env.RTK_HINT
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

function load(root: string | null = tempDir()) {
	const handlers: Record<string, Function> = {}
	const commands: Record<string, Function> = {}
	const notices: string[] = []
	const logs: string[] = []
	plugin({
		on: (name: string, handler: Function) => (handlers[name] = handler),
		registerCommand: (name: string, _: unknown, run: Function) => (commands[name] = run),
		logger: { log: (text: string) => logs.push(text) },
		system: { workspaceRoot: root && pathToFileURL(root) },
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
	return { call, result, start, status, logs, root }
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
	expect(await p.status()).toContain('cannot find rtk')
})
