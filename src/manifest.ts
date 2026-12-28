import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getErrnoCode, getErrorMessage } from './errors.ts';

export const MANIFEST_FILENAME = '.vendor-sources.json';
export const DEFAULT_VENDOR_DIR = 'repos';
export const SYNC_HASH_FILENAME = '.sync-hash';
export const MATERIALIZE_TMP_PREFIX = '.vendor-sources-tmp-';

export type ParsedGitRepoUrl =
	| { kind: 'remote'; host: string; segments: string[] }
	| { kind: 'file'; filePath: string };

export interface GitRepoEntry {
	source?: 'git';
	repo: string;
	commit: string;
	ref?: string;
	package?: string;
	tagTemplate?: string;
}

export interface ResolvedRepoEntry extends GitRepoEntry {
	name: string;
	targetPath: string;
}

export interface ResolvedManifest {
	workspaceDir: string;
	manifestPath: string;
	dir: string;
	vendorDir: string;
	repos: ResolvedRepoEntry[];
}

const SAFE_HOST_RE = /^[a-z0-9._-]+$/;
const SCP_SSH_RE = /^[^@\s/:]+@([^:\s/]+):(.+)$/;
const COMMIT_SHA_RE = /^[0-9a-fA-F]{40}$/;

export function normalizeCommitSha(raw: string): string | null {
	return COMMIT_SHA_RE.test(raw) ? raw.toLowerCase() : null;
}

export function isValidGitRef(ref: string): boolean {
	return ref.length > 0 && !ref.startsWith('-') && !ref.includes('\0') && !/\s/.test(ref);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateHost(host: string, repoUrl: string): string {
	if (!SAFE_HOST_RE.test(host) || host === '.' || host === '..') {
		throw new Error(`Invalid repository host "${host}" in URL: ${repoUrl}`);
	}
	return host;
}

function validateRepoSegments(rawSegments: string[], repoUrl: string): string[] {
	if (rawSegments.length < 2) {
		throw new Error(
			`Repository URL must include at least owner and repository segments: ${repoUrl}`,
		);
	}

	const lastIndex = rawSegments.length - 1;
	const segments = rawSegments.map((segment, index) =>
		index === lastIndex && segment.endsWith('.git') ? segment.slice(0, -4) : segment,
	);

	for (const segment of segments) {
		if (
			segment.length === 0 ||
			segment === '.' ||
			segment === '..' ||
			segment.includes('\0') ||
			segment.includes('\\')
		) {
			throw new Error(`Invalid path segment in repository URL: ${repoUrl}`);
		}
	}

	return segments;
}

function pathExists(filePath: string): boolean {
	try {
		lstatSync(filePath);
		return true;
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return false;
		}
		throw error;
	}
}

export function findWorkspaceRoot(startDir: string): string {
	const resolvedStart = path.resolve(startDir);
	let current = resolvedStart;

	while (true) {
		if (pathExists(path.join(current, MANIFEST_FILENAME))) {
			return current;
		}
		if (pathExists(path.join(current, '.git'))) {
			break;
		}
		const parent = path.dirname(current);
		if (parent === current) {
			break;
		}
		current = parent;
	}

	throw new Error(
		`Manifest not found: no ${MANIFEST_FILENAME} found in ${resolvedStart} or its parent directories.`,
	);
}

export function isWithinDirectory(parentDir: string, candidatePath: string): boolean {
	const relative = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
	return (
		relative.length > 0 &&
		relative !== '..' &&
		!relative.startsWith(`..${path.sep}`) &&
		!relative.startsWith('../') &&
		!relative.startsWith('..\\') &&
		!path.isAbsolute(relative)
	);
}

export function assertContainedPath(
	parentDir: string,
	candidatePath: string,
	label: string,
	options?: { allowLeafSymlink?: boolean },
): string {
	const resolvedParent = path.resolve(parentDir);
	const resolvedCandidate = path.resolve(candidatePath);

	if (!isWithinDirectory(resolvedParent, resolvedCandidate)) {
		throw new Error(`${label} resolves outside ${resolvedParent}: ${candidatePath}`);
	}

	let realParent: string;
	try {
		realParent = realpathSync(resolvedParent);
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			return resolvedCandidate;
		}
		throw error;
	}

	let current = resolvedCandidate;
	if (options?.allowLeafSymlink) {
		try {
			if (lstatSync(resolvedCandidate).isSymbolicLink()) {
				current = path.dirname(resolvedCandidate);
			}
		} catch (error) {
			const code = getErrnoCode(error);
			if (code !== 'ENOENT' && code !== 'ENOTDIR') {
				throw error;
			}
		}
	}
	while (true) {
		try {
			const realExisting = realpathSync(current);
			const contained =
				current === resolvedCandidate
					? isWithinDirectory(realParent, realExisting)
					: realExisting === realParent || isWithinDirectory(realParent, realExisting);
			if (!contained) {
				throw new Error(`${label} escapes ${resolvedParent} via symlink: ${candidatePath}`);
			}
			break;
		} catch (error) {
			const code = getErrnoCode(error);
			if (code !== 'ENOENT' && code !== 'ENOTDIR') {
				throw error;
			}

			// A dangling symlink raises ENOENT on realpathSync; inspect its target directly.
			try {
				const stat = lstatSync(current);
				if (stat.isSymbolicLink()) {
					const linkTarget = path.resolve(path.dirname(current), readlinkSync(current));
					const contained =
						current === resolvedCandidate
							? isWithinDirectory(realParent, linkTarget)
							: linkTarget === realParent || isWithinDirectory(realParent, linkTarget);
					if (!contained) {
						throw new Error(`${label} escapes ${resolvedParent} via symlink: ${candidatePath}`);
					}
					break;
				}
			} catch (lstatError) {
				const lstatCode = getErrnoCode(lstatError);
				if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
					throw lstatError;
				}
			}

			const next = path.dirname(current);
			if (next === current) {
				break;
			}
			current = next;
		}
	}

	return resolvedCandidate;
}

export function parseGitRepoUrl(repoUrl: string): ParsedGitRepoUrl {
	if (
		typeof repoUrl !== 'string' ||
		repoUrl.trim().length === 0 ||
		repoUrl !== repoUrl.trim() ||
		repoUrl.includes('\0') ||
		repoUrl.startsWith('-')
	) {
		throw new Error(`Invalid git repository URL: ${JSON.stringify(repoUrl)}`);
	}

	if (/^(https?|ssh):\/\//i.test(repoUrl)) {
		let url: URL;
		try {
			url = new URL(repoUrl);
		} catch (error) {
			throw new Error(`Malformed git repository URL "${repoUrl}": ${getErrorMessage(error)}`, {
				cause: error,
			});
		}

		if (url.hostname.length === 0) {
			throw new Error(`Git repository URL is missing a hostname: ${repoUrl}`);
		}

		const normalizedHost = validateHost(
			`${url.hostname.toLowerCase()}${url.port ? `_${url.port}` : ''}`,
			repoUrl,
		);

		let decodedPathname: string;
		try {
			decodedPathname = decodeURIComponent(url.pathname);
		} catch (error) {
			throw new Error(
				`Invalid percent-encoding in git repository URL "${repoUrl}": ${getErrorMessage(error)}`,
				{
					cause: error,
				},
			);
		}

		const trimmedPath = decodedPathname.replace(/^\/+|\/+$/g, '');
		const rawSegments = trimmedPath.length === 0 ? [] : trimmedPath.split('/');
		const segments = validateRepoSegments(rawSegments, repoUrl);

		return { kind: 'remote', host: normalizedHost, segments };
	}

	if (/^file:\/\//i.test(repoUrl)) {
		let filePath: string;
		try {
			filePath = fileURLToPath(new URL(repoUrl));
		} catch (error) {
			throw new Error(`Malformed file:// repository URL "${repoUrl}": ${getErrorMessage(error)}`, {
				cause: error,
			});
		}

		if (filePath.length === 0 || filePath.includes('\0')) {
			throw new Error(`Invalid file:// repository URL: ${repoUrl}`);
		}

		return { kind: 'file', filePath };
	}

	const scpMatch = SCP_SSH_RE.exec(repoUrl);
	if (scpMatch) {
		const host = validateHost(scpMatch[1]!.toLowerCase(), repoUrl);
		const repoPath = scpMatch[2]!;
		if (repoPath.startsWith('/')) {
			throw new Error(`SCP-style git repository URL path must not start with "/": ${repoUrl}`);
		}
		const segments = validateRepoSegments(repoPath.split('/'), repoUrl);
		return { kind: 'remote', host, segments };
	}

	throw new Error(`Unsupported or malformed git repository URL: ${repoUrl}`);
}

function validateDir(rawDir: unknown): string {
	if (rawDir === undefined) {
		return DEFAULT_VENDOR_DIR;
	}
	if (
		typeof rawDir !== 'string' ||
		rawDir.length === 0 ||
		rawDir.includes('\0') ||
		rawDir.includes('\\')
	) {
		throw new Error('Manifest "dir" must be a non-empty relative POSIX path.');
	}
	if (path.isAbsolute(rawDir) || rawDir.startsWith('/')) {
		throw new Error(`Manifest "dir" must be a relative path: ${rawDir}`);
	}

	const trimmed = rawDir.replace(/\/+$/, '');
	if (trimmed.length === 0) {
		throw new Error('Manifest "dir" must be a non-empty relative path.');
	}

	const segments = trimmed.split('/');
	for (const segment of segments) {
		if (segment.length === 0 || segment === '.' || segment === '..') {
			throw new Error(`Manifest "dir" contains invalid path segment: ${rawDir}`);
		}
	}

	return segments.join('/');
}

function validateRepoName(name: string): string[] {
	if (
		name.length === 0 ||
		name.includes('\0') ||
		name.includes('\\') ||
		name.startsWith('/') ||
		name.endsWith('/')
	) {
		throw new Error(
			`Manifest repo name "${name}" must be a valid relative path without leading or trailing "/".`,
		);
	}

	const segments = name.split('/');
	for (const segment of segments) {
		if (segment.length === 0 || segment === '.' || segment === '..') {
			throw new Error(`Manifest repo name "${name}" contains an invalid path segment.`);
		}
	}

	const firstLower = segments[0]!.toLowerCase();
	if (
		firstLower === SYNC_HASH_FILENAME.toLowerCase() ||
		firstLower.startsWith(MATERIALIZE_TMP_PREFIX.toLowerCase())
	) {
		throw new Error(`Manifest repo name "${name}" uses a reserved name.`);
	}

	return segments;
}

function validateOptionalString(
	entry: Record<string, unknown>,
	field: string,
	name: string,
): string | undefined {
	const value = entry[field];
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Error(`Manifest entry "${name}" field "${field}" must be a non-empty string.`);
	}
	return value;
}

export function loadManifest(workspaceDir: string): ResolvedManifest {
	const resolvedWorkspace = path.resolve(workspaceDir);
	const manifestPath = path.join(resolvedWorkspace, MANIFEST_FILENAME);

	let rawText: string;
	try {
		rawText = readFileSync(manifestPath, 'utf8');
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			throw new Error(`Manifest not found: ${manifestPath}`);
		}
		throw new Error(`Failed to read manifest ${manifestPath}: ${getErrorMessage(error)}`, {
			cause: error,
		});
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		throw new Error(`Invalid JSON in manifest ${manifestPath}: ${getErrorMessage(error)}`, {
			cause: error,
		});
	}

	if (!isPlainObject(parsed)) {
		throw new Error(`Manifest ${manifestPath} must contain a JSON object.`);
	}

	const dir = validateDir(parsed.dir);
	const vendorDir = assertContainedPath(
		resolvedWorkspace,
		path.resolve(resolvedWorkspace, dir),
		'manifest "dir"',
	);

	if (!isPlainObject(parsed.repos)) {
		throw new Error(`Manifest ${manifestPath} must define a "repos" object.`);
	}

	const rawRepos = parsed.repos;
	const sortedNames = Object.keys(rawRepos).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const lowerNameToOriginal = new Map<string, string>();
	const validatedEntries: Array<{ name: string; segments: string[]; lowerSegments: string[] }> = [];

	for (const name of sortedNames) {
		const segments = validateRepoName(name);
		const lower = name.toLowerCase();
		const existing = lowerNameToOriginal.get(lower);
		if (existing !== undefined) {
			throw new Error(
				`Manifest repo entries "${existing}" and "${name}" collide on case-insensitive filesystems.`,
			);
		}
		lowerNameToOriginal.set(lower, name);
		validatedEntries.push({
			name,
			segments,
			lowerSegments: segments.map((segment) => segment.toLowerCase()),
		});
	}

	const repos: ResolvedRepoEntry[] = [];

	for (const { name, segments: nameSegments, lowerSegments } of validatedEntries) {
		for (let i = 1; i < lowerSegments.length; i++) {
			const lowerPrefix = lowerSegments.slice(0, i).join('/');
			const conflicting = lowerNameToOriginal.get(lowerPrefix);
			if (conflicting !== undefined) {
				throw new Error(`Manifest repo entries "${conflicting}" and "${name}" overlap.`);
			}
		}

		const rawEntry = rawRepos[name];
		if (!isPlainObject(rawEntry)) {
			throw new Error(`Manifest entry "${name}" must be an object.`);
		}

		const sourceValue = validateOptionalString(rawEntry, 'source', name);
		if (sourceValue === 'registry') {
			throw new Error(
				`Manifest entry "${name}" uses source: "registry", which is not supported in Phase 1 (registry resolvers arrive in Phase 2).`,
			);
		}
		if (sourceValue !== undefined && sourceValue !== 'git') {
			throw new Error(
				`Manifest entry "${name}" has unsupported source "${sourceValue}". Expected "git".`,
			);
		}

		const pkg = validateOptionalString(rawEntry, 'package', name);
		const tagTemplate = validateOptionalString(rawEntry, 'tagTemplate', name);
		const ref = validateOptionalString(rawEntry, 'ref', name);
		if (ref !== undefined && !isValidGitRef(ref)) {
			throw new Error(
				`Manifest entry "${name}" field "ref" must not start with "-", or contain whitespace or NUL bytes.`,
			);
		}

		if (typeof rawEntry.repo !== 'string' || rawEntry.repo.trim().length === 0) {
			throw new Error(`Manifest entry "${name}" must define a non-empty "repo" URL.`);
		}
		parseGitRepoUrl(rawEntry.repo);

		const normalizedCommit =
			typeof rawEntry.commit === 'string' ? normalizeCommitSha(rawEntry.commit) : null;
		if (normalizedCommit === null) {
			throw new Error(
				`Manifest entry "${name}" must define a 40-character hexadecimal "commit" SHA.`,
			);
		}

		const targetPath = assertContainedPath(
			vendorDir,
			path.resolve(vendorDir, ...nameSegments),
			`manifest repo "${name}"`,
			{ allowLeafSymlink: true },
		);

		const entry: ResolvedRepoEntry = {
			name,
			targetPath,
			repo: rawEntry.repo,
			commit: normalizedCommit,
		};
		if (sourceValue !== undefined) {
			entry.source = sourceValue;
		}
		if (ref !== undefined) {
			entry.ref = ref;
		}
		if (pkg !== undefined) {
			entry.package = pkg;
		}
		if (tagTemplate !== undefined) {
			entry.tagTemplate = tagTemplate;
		}

		repos.push(entry);
	}

	return {
		workspaceDir: resolvedWorkspace,
		manifestPath,
		dir,
		vendorDir,
		repos,
	};
}
