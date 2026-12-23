import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Release files of rtk-ai/rtk, by `${process.platform}-${process.arch}`. */
export const FILES: Record<string, string> = {
	'darwin-arm64': 'rtk-aarch64-apple-darwin.tar.gz',
	'darwin-x64': 'rtk-x86_64-apple-darwin.tar.gz',
	// The musl builds are static, so they run on any distribution.
	'linux-arm64': 'rtk-aarch64-unknown-linux-musl.tar.gz',
	'linux-x64': 'rtk-x86_64-unknown-linux-musl.tar.gz',
	'win32-x64': 'rtk-x86_64-pc-windows-msvc.zip',
}

const RELEASES = 'https://github.com/rtk-ai/rtk/releases'
const MAX_BYTES = 64 * 1024 * 1024
const DOWNLOAD_MS = 120_000
/** How often a copy that works is compared with the newest release. */
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000

const executable = process.platform === 'win32' ? 'rtk.exe' : 'rtk'

/** Where release files come from: the newest release, or one version when `version` names it. */
export function releaseBase(version?: string): string {
	const wanted = version?.trim().replace(/^v/, '')
	if (wanted && !/^\d+\.\d+\.\d+[\w.-]*$/.test(wanted)) throw new Error('RTK_DOWNLOAD_VERSION is not a version such as 1.4.0')
	return wanted ? `${RELEASES}/download/v${wanted}` : `${RELEASES}/latest/download`
}

interface State {
	/** SHA-256 of the release file the installed copy came from. */
	sha256: string
	version: string
	checked: number
}

const stateFile = (cacheDir: string) => path.join(cacheDir, 'current.json')
const copyPath = (cacheDir: string, sha256: string) => path.join(cacheDir, `rtk-${sha256.slice(0, 16)}`, executable)

function readState(cacheDir: string): State | null {
	try {
		const state = JSON.parse(readFileSync(stateFile(cacheDir), 'utf8'))
		if (typeof state?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(state.sha256) && existsSync(copyPath(cacheDir, state.sha256))) {
			return { sha256: state.sha256, version: String(state.version ?? ''), checked: Number(state.checked) || 0 }
		}
	} catch {}
	return null
}

export interface Copy {
	path: string
	version: string
	/** Whether it is time to look for a newer release. */
	stale: boolean
}

/** The plugin's own rtk, when it has one. */
export function installed(cacheDir: string, now = Date.now()): Copy | null {
	const state = readState(cacheDir)
	return state && { path: copyPath(cacheDir, state.sha256), version: state.version, stale: now - state.checked >= CHECK_EVERY_MS }
}

async function get(url: string, limit: number): Promise<Uint8Array> {
	const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) })
	if (!response.ok) throw new Error(`the download answered ${response.status}`)
	const bytes = new Uint8Array(await response.arrayBuffer())
	if (bytes.length > limit) throw new Error('the download is larger than expected')
	return bytes
}

function run(file: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { timeout: 60_000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
	})
}

export interface UpdateOptions {
	/** A server that holds `checksums.txt` and the release files of one release. */
	base?: string
	file?: string
	now?: number
}

/**
 * Brings the plugin's own rtk up to the release at `base`, by default the newest one, and returns
 * it. The release's `checksums.txt` names the SHA-256 of each file: a download that does not match
 * is never unpacked. That proves the file is the one the release lists, not that the release can
 * be trusted. Nothing outside the cache directory is touched.
 */
export async function update(cacheDir: string, options: UpdateOptions = {}): Promise<Copy & { changed: boolean }> {
	const file = options.file ?? FILES[`${process.platform}-${process.arch}`]
	if (!file) throw new Error(`no rtk build for ${process.platform}-${process.arch}`)
	const base = (options.base ?? releaseBase()).replace(/\/+$/, '')
	const now = options.now ?? Date.now()

	const sums = new TextDecoder().decode(await get(`${base}/checksums.txt`, 1024 * 1024))
	const sha256 = sums
		.split('\n')
		.map((line) => line.trim().split(/\s+/))
		.find(([hash, name]) => name?.replace(/^\*/, '') === file && /^[0-9a-f]{64}$/.test(hash ?? ''))?.[0]
	if (!sha256) throw new Error('the release lists no checksum for this system')

	await mkdir(cacheDir, { recursive: true })
	const state = readState(cacheDir)
	if (state?.sha256 === sha256) {
		await writeFile(stateFile(cacheDir), JSON.stringify({ ...state, checked: now }))
		return { path: copyPath(cacheDir, sha256), version: state.version, stale: false, changed: false }
	}

	const bytes = await get(`${base}/${file}`, MAX_BYTES)
	if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('the download does not match the SHA-256 the release lists')

	// Unpacked beside the target and moved into place in one step, so a half-written rtk is never run.
	const target = copyPath(cacheDir, sha256)
	const staging = path.join(cacheDir, `incoming-${randomBytes(6).toString('hex')}.tmp`)
	try {
		await mkdir(staging, { recursive: true })
		const archive = path.join(staging, file)
		await writeFile(archive, bytes)
		// bsdtar, which macOS and Windows ship, reads zip as well as tar.gz.
		await run('tar', ['-xf', archive, '-C', staging]).catch(() => Promise.reject(new Error('the archive could not be unpacked')))
		await rm(archive)
		const fresh = path.join(staging, executable)
		if (!existsSync(fresh)) throw new Error('the archive holds no rtk')
		if (process.platform !== 'win32') await chmod(fresh, 0o755)
		// A release that cannot even start must not replace a copy that works.
		const version = (await run(fresh, ['--version']).catch(() => '')).match(/^rtk (\d+\.\d+\.\d+\S*)/)?.[1]
		if (!version) throw new Error('the downloaded rtk does not run on this system')
		try {
			await rename(staging, path.dirname(target))
		} catch (error) {
			// Another Amp process installed it first.
			if (!existsSync(target)) throw error
		}
		await writeFile(stateFile(cacheDir), JSON.stringify({ sha256, version, checked: now }))
		// The copy this one replaces stays, because another Amp session may still be running it.
		const keep = new Set([path.basename(path.dirname(target)), state && path.basename(path.dirname(copyPath(cacheDir, state.sha256)))])
		for (const name of await readdir(cacheDir)) {
			if (/^rtk-[0-9a-f]{16}$/.test(name) && !keep.has(name)) await rm(path.join(cacheDir, name), { recursive: true, force: true }).catch(() => {})
		}
		return { path: target, version, stale: false, changed: true }
	} finally {
		await rm(staging, { recursive: true, force: true }).catch(() => {})
	}
}

/**
 * On Windows `ls`, `grep` and `head` are not programs, and rtk needs them as programs. Git for
 * Windows ships them in `usr\bin`, which its installer leaves off PATH. Returns that directory
 * when PATH lacks the tools and Git has them, otherwise null.
 */
export function gitToolsDirectory(
	env: Record<string, string | undefined>,
	exists: (file: string) => boolean = existsSync,
	windows = process.platform === 'win32',
): string | null {
	if (!windows) return null
	const win = path.win32
	const dirs = (env.PATH ?? env.Path ?? '').split(';').filter(Boolean)
	if (dirs.some((dir) => exists(win.join(dir, 'ls.exe')))) return null
	const roots = new Set<string>()
	for (const dir of dirs) {
		if (!exists(win.join(dir, 'git.exe'))) continue
		// Git\cmd\git.exe, Git\bin\git.exe and Git\mingw64\bin\git.exe.
		roots.add(win.dirname(dir))
		roots.add(win.dirname(win.dirname(dir)))
	}
	for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && win.join(env.LOCALAPPDATA, 'Programs')]) {
		if (base) roots.add(win.join(base, 'Git'))
	}
	for (const root of roots) {
		const tools = win.join(root, 'usr', 'bin')
		if (exists(win.join(tools, 'ls.exe'))) return tools
	}
	return null
}
