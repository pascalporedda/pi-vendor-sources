import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getErrnoCode, getExecErrorDetail } from './errors.ts';
import {
	assertContainedPath,
	isValidGitRef,
	normalizeCommitSha,
	parseGitRepoUrl,
} from './manifest.ts';

export const CACHE_ROOT_ENV = 'VENDOR_SOURCES_CACHE_DIR';
export const STALE_TMP_MAX_AGE_MS = 60 * 60 * 1000;

export interface CacheTarget {
	repo: string;
	commit: string;
	ref?: string;
}

export interface EnsureCachedResult {
	cachePath: string;
	fetched: boolean;
}

const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const SAFE_GIT_CONFIG_ARGS = [
	'-c',
	'core.hooksPath=/dev/null',
	'-c',
	'core.autocrlf=false',
	'-c',
	'core.eol=lf',
	'-c',
	'submodule.recurse=false',
	'-c',
	'filter.lfs.smudge=',
	'-c',
	'filter.lfs.process=',
	'-c',
	'filter.lfs.required=false',
] as const;

const execFileAsync = promisify(execFile);

async function runGit(
	args: string[],
	context: string,
	repo: string,
	commit: string,
): Promise<string> {
	try {
		const { stdout } = await execFileAsync('git', args, {
			env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
			encoding: 'utf8',
			maxBuffer: GIT_MAX_BUFFER,
		});
		return stdout;
	} catch (err) {
		const detail = getExecErrorDetail(err);
		throw new Error(`git ${context} failed for ${repo}@${commit}: ${detail}`, { cause: err });
	}
}

function applyImmutablePermissions(dir: string): void {
	// Set 0755 before recursing so non-writable source dirs remain traversable and 0444 files stay removable.
	chmodSync(dir, 0o755);
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) {
			continue;
		}
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			applyImmutablePermissions(entryPath);
		} else if (entry.isFile()) {
			chmodSync(entryPath, 0o444);
		}
	}
}

export function getCacheRoot(): string {
	const envValue = process.env[CACHE_ROOT_ENV];
	if (envValue !== undefined && envValue.trim() !== '') {
		return path.resolve(envValue.trim());
	}
	return path.join(os.homedir(), '.cache', 'vendor-sources');
}

function isCacheDirPresent(cachePath: string): boolean {
	try {
		return lstatSync(cachePath).isDirectory();
	} catch (err) {
		if (getErrnoCode(err) === 'ENOENT') {
			return false;
		}
		throw err;
	}
}

export function getCachePath(target: CacheTarget, cacheRoot = getCacheRoot()): string {
	const root = path.resolve(cacheRoot);
	const commit = normalizeCommitSha(target.commit);
	if (commit === null) {
		throw new Error(`Invalid commit SHA "${target.commit}": expected 40-character hexadecimal SHA`);
	}

	const parsed = parseGitRepoUrl(target.repo);
	let candidate: string;
	if (parsed.kind === 'remote') {
		const namespaceSegments = parsed.segments.slice(0, -1);
		const repoName = parsed.segments[parsed.segments.length - 1];
		candidate = path.join(root, parsed.host, ...namespaceSegments, `${repoName}@${commit}`);
	} else {
		const rawName = path.basename(parsed.filePath).replace(/\.git$/, '');
		const sanitized = rawName.replace(/[^A-Za-z0-9._-]/g, '_');
		const safeName =
			sanitized === '' || sanitized === '.' || sanitized === '..' ? 'repo' : sanitized;
		const pathHash = createHash('sha256').update(parsed.filePath).digest('hex').slice(0, 8);
		candidate = path.join(root, 'local', `${safeName}-${pathHash}@${commit}`);
	}

	return assertContainedPath(root, candidate, 'cache entry');
}

export function isCached(target: CacheTarget, cacheRoot = getCacheRoot()): boolean {
	return isCacheDirPresent(getCachePath(target, cacheRoot));
}

export function sweepStaleTmpDirs(
	cacheRoot = getCacheRoot(),
	maxAgeMs = STALE_TMP_MAX_AGE_MS,
): number {
	const tmpRoot = path.join(path.resolve(cacheRoot), '.tmp');
	let entries: string[];
	try {
		entries = readdirSync(tmpRoot);
	} catch (err) {
		if (getErrnoCode(err) === 'ENOENT') {
			return 0;
		}
		throw err;
	}

	const now = Date.now();
	let removed = 0;
	for (const entry of entries) {
		if (!entry.startsWith('fetch-')) {
			continue;
		}
		const entryPath = path.join(tmpRoot, entry);
		let mtimeMs: number;
		try {
			mtimeMs = lstatSync(entryPath).mtimeMs;
		} catch (err) {
			if (getErrnoCode(err) === 'ENOENT') {
				continue;
			}
			throw err;
		}
		if (now - mtimeMs >= maxAgeMs) {
			rmSync(entryPath, { recursive: true, force: true });
			removed++;
		}
	}

	return removed;
}

export async function ensureCached(
	target: CacheTarget,
	cacheRoot = getCacheRoot(),
): Promise<EnsureCachedResult> {
	const root = path.resolve(cacheRoot);
	const cachePath = getCachePath(target, root);
	const commit = target.commit.toLowerCase();

	if (isCacheDirPresent(cachePath)) {
		return { cachePath, fetched: false };
	}

	const tmpRoot = path.join(root, '.tmp');
	mkdirSync(tmpRoot, { recursive: true });
	sweepStaleTmpDirs(root);
	const tmpDir = path.join(tmpRoot, `fetch-${process.pid}-${randomBytes(6).toString('hex')}`);
	mkdirSync(tmpDir, { mode: 0o755 });

	try {
		await runGit(
			['-C', tmpDir, '-c', 'init.templateDir=', 'init', '-q'],
			'init',
			target.repo,
			commit,
		);
		await runGit(
			['-C', tmpDir, 'remote', 'add', 'origin', '--', target.repo],
			'remote add',
			target.repo,
			commit,
		);

		const fallbackRef =
			target.ref !== undefined && isValidGitRef(target.ref) ? target.ref : undefined;
		let usedRefFallback = false;

		try {
			await runGit(
				['-C', tmpDir, ...SAFE_GIT_CONFIG_ARGS, 'fetch', '--depth', '1', 'origin', commit],
				'fetch',
				target.repo,
				commit,
			);
		} catch (commitErr) {
			if (fallbackRef === undefined) {
				throw commitErr;
			}
			try {
				await runGit(
					['-C', tmpDir, ...SAFE_GIT_CONFIG_ARGS, 'fetch', '--depth', '1', 'origin', fallbackRef],
					'fetch',
					target.repo,
					commit,
				);
				usedRefFallback = true;
			} catch (refErr) {
				const commitDetail = getExecErrorDetail(commitErr);
				const refDetail = getExecErrorDetail(refErr);
				throw new Error(
					`git fetch failed for ${target.repo}@${commit}: commit fetch failed (${commitDetail}); ref "${fallbackRef}" fallback failed (${refDetail})`,
					{ cause: refErr },
				);
			}
		}

		await runGit(
			['-C', tmpDir, ...SAFE_GIT_CONFIG_ARGS, 'checkout', '-q', '--detach', 'FETCH_HEAD'],
			'checkout',
			target.repo,
			commit,
		);

		const head = (
			await runGit(['-C', tmpDir, 'rev-parse', 'HEAD'], 'rev-parse', target.repo, commit)
		)
			.trim()
			.toLowerCase();
		if (head !== commit) {
			if (usedRefFallback) {
				throw new Error(
					`Checked out commit mismatch for ${target.repo}: ref "${fallbackRef}" resolved to ${head}, expected pinned commit ${commit} (the ref may have moved)`,
				);
			}
			throw new Error(
				`Checked out commit mismatch for ${target.repo}: expected ${commit}, got ${head}`,
			);
		}

		rmSync(path.join(tmpDir, '.git'), { recursive: true, force: true });
		applyImmutablePermissions(tmpDir);

		mkdirSync(path.dirname(cachePath), { recursive: true });
		try {
			renameSync(tmpDir, cachePath);
		} catch (err) {
			const code = getErrnoCode(err);
			if (
				(code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EISDIR') &&
				isCacheDirPresent(cachePath)
			) {
				rmSync(tmpDir, { recursive: true, force: true });
				return { cachePath, fetched: false };
			}
			throw err;
		}

		return { cachePath, fetched: true };
	} catch (err) {
		rmSync(tmpDir, { recursive: true, force: true });
		throw err;
	}
}
