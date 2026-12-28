import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { ensureCached, getCachePath, getCacheRoot, isCached } from './cache.ts';
import { getErrnoCode } from './errors.ts';
import {
	assertContainedPath,
	loadManifest,
	MATERIALIZE_TMP_PREFIX,
	SYNC_HASH_FILENAME,
	type ResolvedManifest,
	type ResolvedRepoEntry,
} from './manifest.ts';
import {
	isMaterializeMode,
	materializeRepo,
	type MaterializeMode,
	type MaterializeStrategy,
} from './materialize.ts';

export const DEFAULT_FETCH_CONCURRENCY = 4;

export type GitIgnoreStatus = 'ignored' | 'not-ignored' | 'not-git-repo';
export type WorkspaceEntryState =
	| 'directory'
	| 'symlink'
	| 'symlink-mismatch'
	| 'symlink-broken'
	| 'other'
	| 'missing';
export type SyncState = 'synced' | 'stale' | 'not-synced';

export type SyncProgressEvent =
	| { phase: 'fetch-start'; name: string; commit: string }
	| { phase: 'fetch-done'; name: string; commit: string; fetched: boolean }
	| { phase: 'materialize-done'; name: string; commit: string; strategy: MaterializeStrategy };

export interface SyncOptions {
	mode?: MaterializeMode;
	force?: boolean;
	cacheRoot?: string;
	concurrency?: number;
	onProgress?: (event: SyncProgressEvent) => void;
}

export interface SyncRepoResult {
	name: string;
	commit: string;
	ref?: string;
	fetched: boolean;
	strategy: MaterializeStrategy | 'unchanged';
}

export interface SyncResult {
	dir: string;
	vendorDir: string;
	mode: MaterializeMode;
	skipped: boolean;
	repos: SyncRepoResult[];
	pruned: string[];
	gitignoreStatus: GitIgnoreStatus;
	warning?: string;
	durationMs: number;
}

export interface StatusOptions {
	cacheRoot?: string;
}

export interface StatusRepoResult {
	name: string;
	commit: string;
	ref?: string;
	cached: boolean;
	workspace: WorkspaceEntryState;
}

export interface StatusResult {
	dir: string;
	vendorDir: string;
	syncState: SyncState;
	recordedMode: MaterializeMode | null;
	gitignoreStatus: GitIgnoreStatus;
	repos: StatusRepoResult[];
	staleEntries: string[];
}

export interface CleanOptions {
	cacheRoot?: string;
}

export interface CleanResult {
	removed: boolean;
	dir: string;
	vendorDir: string;
}

const SYNC_HASH_HEX_RE = /^[0-9a-f]{64}$/;
const WORKSPACE_LOCK_STALE_MS = 10 * 60 * 1000;
const WORKSPACE_LOCK_CORRUPT_GRACE_MS = 10 * 1000;
const WORKSPACE_LOCK_MAX_RETRIES = 3;

interface WorkspaceLockPayload {
	pid: number;
	token: string;
	createdAt: number;
}

function formatSyncMarker(mode: MaterializeMode, hash: string): string {
	return `${mode}:${hash}`;
}

function parseSyncMarker(raw: string): { mode: MaterializeMode; hash: string } | null {
	const trimmed = raw.trim();
	const sepIndex = trimmed.indexOf(':');
	if (sepIndex === -1) {
		return null;
	}
	const modePart = trimmed.slice(0, sepIndex);
	const hashPart = trimmed.slice(sepIndex + 1);
	if (!isMaterializeMode(modePart) || !SYNC_HASH_HEX_RE.test(hashPart)) {
		return null;
	}
	return { mode: modePart, hash: hashPart };
}

function readSyncMarker(vendorDir: string): string | null {
	const markerPath = path.join(vendorDir, SYNC_HASH_FILENAME);
	try {
		return readFileSync(markerPath, 'utf8').trim();
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return null;
		}
		throw error;
	}
}

function writeSyncMarkerAtomic(vendorDir: string, marker: string): void {
	const tmpPath = path.join(
		vendorDir,
		`${MATERIALIZE_TMP_PREFIX}hash-${process.pid}-${randomBytes(6).toString('hex')}`,
	);
	const finalPath = path.join(vendorDir, SYNC_HASH_FILENAME);
	try {
		writeFileSync(tmpPath, `${marker}\n`, { encoding: 'utf8', mode: 0o644 });
		renameSync(tmpPath, finalPath);
	} catch (error) {
		rmSync(tmpPath, { force: true });
		throw error;
	}
}

function parseLockPayload(raw: string): WorkspaceLockPayload | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			Array.isArray(parsed) ||
			!('pid' in parsed) ||
			!('token' in parsed) ||
			!('createdAt' in parsed)
		) {
			return null;
		}
		if (
			typeof parsed.pid !== 'number' ||
			!Number.isInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			typeof parsed.token !== 'string' ||
			parsed.token.length === 0 ||
			typeof parsed.createdAt !== 'number' ||
			!Number.isFinite(parsed.createdAt)
		) {
			return null;
		}
		return {
			pid: parsed.pid,
			token: parsed.token,
			createdAt: parsed.createdAt,
		};
	} catch {
		return null;
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = getErrnoCode(error);
		if (code === 'ESRCH') {
			return false;
		}
		if (code === 'EPERM') {
			return true;
		}
		throw error;
	}
}

function unlinkIfExists(filePath: string): void {
	try {
		unlinkSync(filePath);
	} catch (error) {
		if (getErrnoCode(error) !== 'ENOENT') {
			throw error;
		}
	}
}

function withWorkspaceLock<T>(
	workspaceDir: string,
	dir: string,
	cacheRoot: string | undefined,
	fn: () => T,
): T {
	const locksDir = path.join(
		cacheRoot !== undefined ? path.resolve(cacheRoot) : getCacheRoot(),
		'.locks',
	);
	mkdirSync(locksDir, { recursive: true });

	let realWorkspaceDir: string;
	try {
		realWorkspaceDir = realpathSync(workspaceDir);
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			realWorkspaceDir = path.resolve(workspaceDir);
		} else {
			throw error;
		}
	}

	const key = createHash('sha256').update(`${realWorkspaceDir}:${dir}`).digest('hex');
	const lockPath = path.join(locksDir, `${key}.lock`);
	const token = randomBytes(8).toString('hex');

	let acquired = false;
	for (let attempt = 0; attempt <= WORKSPACE_LOCK_MAX_RETRIES; attempt++) {
		try {
			const fd = openSync(lockPath, 'wx', 0o644);
			try {
				const payload = JSON.stringify({
					pid: process.pid,
					token,
					createdAt: Date.now(),
				});
				writeFileSync(fd, payload, 'utf8');
			} finally {
				closeSync(fd);
			}
			acquired = true;
			break;
		} catch (error) {
			if (getErrnoCode(error) !== 'EEXIST') {
				throw error;
			}

			let rawLock: string;
			try {
				rawLock = readFileSync(lockPath, 'utf8');
			} catch (readError) {
				if (getErrnoCode(readError) === 'ENOENT') {
					if (attempt < WORKSPACE_LOCK_MAX_RETRIES) {
						continue;
					}
					break;
				}
				throw readError;
			}

			const parsed = parseLockPayload(rawLock);
			let isStale = false;
			if (parsed !== null) {
				if (
					Date.now() - parsed.createdAt >= WORKSPACE_LOCK_STALE_MS ||
					!isProcessAlive(parsed.pid)
				) {
					isStale = true;
				}
			} else {
				try {
					const stat = lstatSync(lockPath);
					if (Date.now() - stat.mtimeMs > WORKSPACE_LOCK_CORRUPT_GRACE_MS) {
						isStale = true;
					}
				} catch (statError) {
					if (getErrnoCode(statError) === 'ENOENT') {
						if (attempt < WORKSPACE_LOCK_MAX_RETRIES) {
							continue;
						}
						break;
					}
					throw statError;
				}
			}

			if (isStale && attempt < WORKSPACE_LOCK_MAX_RETRIES) {
				unlinkIfExists(lockPath);
				continue;
			}

			const holderPid = parsed !== null ? String(parsed.pid) : 'unknown';
			throw new Error(
				`Another vendor-sources process (pid ${holderPid}) is modifying "${dir}/". Wait for it to finish or remove ${lockPath} if stale.`,
			);
		}
	}

	if (!acquired) {
		throw new Error(
			`Failed to acquire workspace lock for "${dir}/" after ${WORKSPACE_LOCK_MAX_RETRIES} retries: ${lockPath}`,
		);
	}

	const release = (): void => {
		try {
			const rawLock = readFileSync(lockPath, 'utf8');
			const parsed = parseLockPayload(rawLock);
			if (parsed !== null && parsed.token === token) {
				unlinkIfExists(lockPath);
			}
		} catch (error) {
			if (getErrnoCode(error) !== 'ENOENT') {
				throw error;
			}
		}
	};

	let result: T;
	try {
		result = fn();
	} catch (error) {
		release();
		throw error;
	}
	release();
	return result;
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) {
		return [];
	}
	const results: R[] = [];
	let nextIndex = 0;

	async function runWorker(): Promise<void> {
		while (nextIndex < items.length) {
			const currentIndex = nextIndex++;
			results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
		}
	}

	const workerCount = Math.min(concurrency, items.length);
	await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	return results;
}

function getGitIgnoreWarning(dir: string, status: GitIgnoreStatus): string | undefined {
	if (status === 'not-ignored') {
		return `"${dir}/" is not ignored by git. Add "${dir}/" to .gitignore to avoid committing vendored sources.`;
	}
	return undefined;
}

function inspectWorkspaceTarget(repo: ResolvedRepoEntry, cacheRoot?: string): WorkspaceEntryState {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(repo.targetPath);
	} catch (error) {
		const code = getErrnoCode(error);
		if (code === 'ENOENT' || code === 'ENOTDIR') {
			return 'missing';
		}
		throw error;
	}

	if (stats.isDirectory()) {
		return 'directory';
	}

	if (stats.isSymbolicLink()) {
		const expectedCachePath = getCachePath({ repo: repo.repo, commit: repo.commit }, cacheRoot);
		let targetStats: ReturnType<typeof statSync>;
		try {
			targetStats = statSync(repo.targetPath);
		} catch (error) {
			const code = getErrnoCode(error);
			if (code === 'ENOENT' || code === 'ENOTDIR') {
				return 'symlink-broken';
			}
			throw error;
		}

		if (!targetStats.isDirectory()) {
			return 'symlink-broken';
		}

		try {
			lstatSync(expectedCachePath);
		} catch (error) {
			if (getErrnoCode(error) === 'ENOENT') {
				return 'symlink-mismatch';
			}
			throw error;
		}

		return realpathSync(repo.targetPath) === realpathSync(expectedCachePath)
			? 'symlink'
			: 'symlink-mismatch';
	}

	return 'other';
}

function matchesExpectedMode(state: WorkspaceEntryState, mode: MaterializeMode): boolean {
	return mode === 'symlink' ? state === 'symlink' : state === 'directory';
}

export function computeSyncHash(manifest: ResolvedManifest, mode: MaterializeMode): string {
	const payload = JSON.stringify({
		version: 1,
		mode,
		dir: manifest.dir,
		repos: manifest.repos.map((repo) => ({
			name: repo.name,
			repo: repo.repo,
			commit: repo.commit,
			ref: repo.ref ?? null,
			package: repo.package ?? null,
			tagTemplate: repo.tagTemplate ?? null,
		})),
	});
	return createHash('sha256').update(payload).digest('hex');
}

export function findStaleEntries(manifest: ResolvedManifest): string[] {
	const declaredTargets = new Set<string>();
	const declaredAncestors = new Set<string>();

	for (const repo of manifest.repos) {
		declaredTargets.add(repo.name);
		const segments = repo.name.split('/');
		for (let i = 1; i < segments.length; i++) {
			declaredAncestors.add(segments.slice(0, i).join('/'));
		}
	}

	const stale: string[] = [];

	function walk(currentDir: string, prefix: string): void {
		let entries;
		try {
			entries = readdirSync(currentDir, { withFileTypes: true });
		} catch (error) {
			if (getErrnoCode(error) === 'ENOENT') {
				return;
			}
			throw error;
		}

		for (const entry of entries) {
			const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
			if (prefix === '' && entry.name === SYNC_HASH_FILENAME) {
				continue;
			}
			if (declaredTargets.has(relPath)) {
				continue;
			}
			if (declaredAncestors.has(relPath)) {
				if (entry.isDirectory()) {
					walk(path.join(currentDir, entry.name), relPath);
				} else {
					stale.push(relPath);
				}
				continue;
			}
			stale.push(relPath);
		}
	}

	walk(manifest.vendorDir, '');
	stale.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return stale;
}

export function checkGitIgnore(workspaceDir: string, dir: string): GitIgnoreStatus {
	const revParse = spawnSync('git', ['-C', workspaceDir, 'rev-parse', '--is-inside-work-tree'], {
		encoding: 'utf8',
	});
	if (revParse.error) {
		throw new Error(`Failed to run git rev-parse in ${workspaceDir}: ${revParse.error.message}`, {
			cause: revParse.error,
		});
	}
	if (revParse.status !== 0 || revParse.stdout.trim() !== 'true') {
		return 'not-git-repo';
	}

	const checkIgnore = spawnSync(
		'git',
		['-C', workspaceDir, 'check-ignore', '-q', '--', `${dir}/`],
		{
			encoding: 'utf8',
		},
	);
	if (checkIgnore.error) {
		throw new Error(
			`Failed to run git check-ignore in ${workspaceDir}: ${checkIgnore.error.message}`,
			{
				cause: checkIgnore.error,
			},
		);
	}
	if (checkIgnore.status === 0) {
		return 'ignored';
	}
	if (checkIgnore.status === 1) {
		return 'not-ignored';
	}

	const detail = checkIgnore.stderr.trim() || `exit status ${String(checkIgnore.status)}`;
	throw new Error(`git check-ignore failed for "${dir}/" in ${workspaceDir}: ${detail}`);
}

export async function syncWorkspace(
	workspaceDir: string,
	options?: SyncOptions,
): Promise<SyncResult> {
	const startTime = performance.now();
	const mode = options?.mode ?? 'auto';
	const force = options?.force ?? false;
	const concurrency = options?.concurrency ?? DEFAULT_FETCH_CONCURRENCY;
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new Error(
			`Invalid concurrency "${String(options?.concurrency)}": expected an integer >= 1.`,
		);
	}

	const manifest = loadManifest(workspaceDir);
	const expectedMarker = formatSyncMarker(mode, computeSyncHash(manifest, mode));

	if (!force) {
		const storedMarker = readSyncMarker(manifest.vendorDir);
		if (
			storedMarker === expectedMarker &&
			manifest.repos.every((repo) =>
				matchesExpectedMode(inspectWorkspaceTarget(repo, options?.cacheRoot), mode),
			) &&
			findStaleEntries(manifest).length === 0
		) {
			const gitignoreStatus = checkGitIgnore(manifest.workspaceDir, manifest.dir);
			const warning = getGitIgnoreWarning(manifest.dir, gitignoreStatus);
			return {
				dir: manifest.dir,
				vendorDir: manifest.vendorDir,
				mode,
				skipped: true,
				repos: manifest.repos.map((repo) => ({
					name: repo.name,
					commit: repo.commit,
					...(repo.ref !== undefined ? { ref: repo.ref } : {}),
					fetched: false,
					strategy: 'unchanged',
				})),
				pruned: [],
				gitignoreStatus,
				...(warning !== undefined ? { warning } : {}),
				durationMs: Math.round(performance.now() - startTime),
			};
		}
	}

	const cachedRepos = await mapWithConcurrency(manifest.repos, concurrency, async (repo) => {
		const target = {
			repo: repo.repo,
			commit: repo.commit,
			...(repo.ref !== undefined ? { ref: repo.ref } : {}),
		};
		if (!isCached(target, options?.cacheRoot)) {
			options?.onProgress?.({ phase: 'fetch-start', name: repo.name, commit: repo.commit });
		}
		const cache = await ensureCached(target, options?.cacheRoot);
		options?.onProgress?.({
			phase: 'fetch-done',
			name: repo.name,
			commit: repo.commit,
			fetched: cache.fetched,
		});
		return { repo, cache };
	});

	const { repos, pruned, gitignoreStatus } = withWorkspaceLock(
		manifest.workspaceDir,
		manifest.dir,
		options?.cacheRoot,
		() => {
			mkdirSync(manifest.vendorDir, { recursive: true });

			const markerPath = path.join(manifest.vendorDir, SYNC_HASH_FILENAME);
			try {
				rmSync(markerPath, { recursive: true, force: false });
			} catch (error) {
				if (getErrnoCode(error) !== 'ENOENT') {
					throw error;
				}
			}

			const stalePruned = findStaleEntries(manifest);
			for (const relPath of stalePruned) {
				const fullPath = assertContainedPath(
					manifest.vendorDir,
					path.resolve(manifest.vendorDir, ...relPath.split('/')),
					`stale entry "${relPath}"`,
					{ allowLeafSymlink: true },
				);
				rmSync(fullPath, { recursive: true, force: true });
			}

			const syncedRepos: SyncRepoResult[] = [];
			for (const { repo, cache } of cachedRepos) {
				const { strategy } = materializeRepo({
					cachePath: cache.cachePath,
					vendorDir: manifest.vendorDir,
					targetPath: repo.targetPath,
					mode,
				});
				options?.onProgress?.({
					phase: 'materialize-done',
					name: repo.name,
					commit: repo.commit,
					strategy,
				});
				syncedRepos.push({
					name: repo.name,
					commit: repo.commit,
					...(repo.ref !== undefined ? { ref: repo.ref } : {}),
					fetched: cache.fetched,
					strategy,
				});
			}

			const ignoreStatus = checkGitIgnore(manifest.workspaceDir, manifest.dir);
			writeSyncMarkerAtomic(manifest.vendorDir, expectedMarker);

			return { repos: syncedRepos, pruned: stalePruned, gitignoreStatus: ignoreStatus };
		},
	);

	const warning = getGitIgnoreWarning(manifest.dir, gitignoreStatus);

	return {
		dir: manifest.dir,
		vendorDir: manifest.vendorDir,
		mode,
		skipped: false,
		repos,
		pruned,
		gitignoreStatus,
		...(warning !== undefined ? { warning } : {}),
		durationMs: Math.round(performance.now() - startTime),
	};
}

export function getStatus(workspaceDir: string, options?: StatusOptions): StatusResult {
	const manifest = loadManifest(workspaceDir);

	let vendorDirExists = true;
	try {
		lstatSync(manifest.vendorDir);
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			vendorDirExists = false;
		} else {
			throw error;
		}
	}

	const storedMarker = vendorDirExists ? readSyncMarker(manifest.vendorDir) : null;
	const parsedMarker = storedMarker !== null ? parseSyncMarker(storedMarker) : null;
	const recordedMode = parsedMarker?.mode ?? null;
	const hashMatches =
		parsedMarker !== null && parsedMarker.hash === computeSyncHash(manifest, parsedMarker.mode);

	const repos: StatusRepoResult[] = manifest.repos.map((repo) => ({
		name: repo.name,
		commit: repo.commit,
		...(repo.ref !== undefined ? { ref: repo.ref } : {}),
		cached: isCached({ repo: repo.repo, commit: repo.commit }, options?.cacheRoot),
		workspace: inspectWorkspaceTarget(repo, options?.cacheRoot),
	}));

	const staleEntries = vendorDirExists ? findStaleEntries(manifest) : [];
	const gitignoreStatus = checkGitIgnore(manifest.workspaceDir, manifest.dir);

	let syncState: SyncState;
	if (!vendorDirExists) {
		syncState = 'not-synced';
	} else if (
		hashMatches &&
		recordedMode !== null &&
		repos.every((repo) => matchesExpectedMode(repo.workspace, recordedMode)) &&
		staleEntries.length === 0
	) {
		syncState = 'synced';
	} else if (
		storedMarker === null &&
		repos.every((repo) => repo.workspace === 'missing') &&
		staleEntries.length === 0
	) {
		syncState = 'not-synced';
	} else {
		syncState = 'stale';
	}

	return {
		dir: manifest.dir,
		vendorDir: manifest.vendorDir,
		syncState,
		recordedMode,
		gitignoreStatus,
		repos,
		staleEntries,
	};
}

export function cleanWorkspace(workspaceDir: string, options?: CleanOptions): CleanResult {
	const manifest = loadManifest(workspaceDir);
	const cleanTarget = assertContainedPath(
		manifest.workspaceDir,
		manifest.vendorDir,
		'clean target',
	);

	return withWorkspaceLock(manifest.workspaceDir, manifest.dir, options?.cacheRoot, () => {
		try {
			lstatSync(cleanTarget);
		} catch (error) {
			if (getErrnoCode(error) === 'ENOENT') {
				return { removed: false, dir: manifest.dir, vendorDir: cleanTarget };
			}
			throw error;
		}

		rmSync(cleanTarget, { recursive: true, force: true });
		return { removed: true, dir: manifest.dir, vendorDir: cleanTarget };
	});
}
