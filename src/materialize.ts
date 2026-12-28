import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { getErrnoCode, getExecErrorDetail } from './errors.ts';
import { assertContainedPath, MATERIALIZE_TMP_PREFIX } from './manifest.ts';

export type MaterializeMode = 'auto' | 'copy' | 'symlink';
export type MaterializeStrategy = 'clonefile' | 'reflink' | 'hardlink' | 'copy' | 'symlink';

export interface MaterializeOptions {
	cachePath: string;
	vendorDir: string;
	targetPath: string;
	mode: MaterializeMode;
	platform?: NodeJS.Platform;
}

export interface MaterializeResult {
	strategy: MaterializeStrategy;
}

const UNSUPPORTED_OR_EXDEV_RE =
	/not supported|unsupported|cross-device|invalid argument|exdev|enotsup|eopnotsupp|failed to clone|invalid option|illegal option/i;

function isUnsupportedOrCrossDeviceError(error: unknown): boolean {
	const target = error instanceof Error && error.cause !== undefined ? error.cause : error;
	const code = getErrnoCode(target);
	if (code === 'EXDEV' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
		return true;
	}
	return UNSUPPORTED_OR_EXDEV_RE.test(getExecErrorDetail(target));
}

function runCp(
	binary: string,
	args: string[],
	strategyLabel: string,
	cachePath: string,
	targetPath: string,
): void {
	try {
		execFileSync(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
	} catch (error) {
		const detail = getExecErrorDetail(error);
		throw new Error(
			`Failed to materialize ${cachePath} to ${targetPath} (${strategyLabel}): ${detail}`,
			{ cause: error },
		);
	}
}

export function isMaterializeMode(value: string): value is MaterializeMode {
	return value === 'auto' || value === 'copy' || value === 'symlink';
}

export function materializeRepo(options: MaterializeOptions): MaterializeResult {
	const resolvedVendorDir = path.resolve(options.vendorDir);
	const resolvedTarget = assertContainedPath(
		resolvedVendorDir,
		options.targetPath,
		'materialization target',
		{
			allowLeafSymlink: true,
		},
	);
	const resolvedCachePath = path.resolve(options.cachePath);

	let cacheStat: ReturnType<typeof lstatSync>;
	try {
		cacheStat = lstatSync(resolvedCachePath);
	} catch (error) {
		if (getErrnoCode(error) === 'ENOENT') {
			throw new Error(`Cache entry does not exist: ${resolvedCachePath}`);
		}
		throw new Error(
			`Failed to inspect cache entry ${resolvedCachePath}: ${getExecErrorDetail(error)}`,
			{ cause: error },
		);
	}
	if (!cacheStat.isDirectory()) {
		throw new Error(`Cache entry is not a directory: ${resolvedCachePath}`);
	}

	mkdirSync(path.dirname(resolvedTarget), { recursive: true });

	const stagePath = path.join(
		resolvedVendorDir,
		`${MATERIALIZE_TMP_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}`,
	);

	let strategy: MaterializeStrategy;
	const platform = options.platform ?? process.platform;
	// Use /bin/cp on macOS so Homebrew GNU cp in PATH does not reject -c (APFS clonefile).
	const cpBinary = platform === 'darwin' && process.platform === 'darwin' ? '/bin/cp' : 'cp';
	try {
		if (options.mode === 'symlink') {
			symlinkSync(resolvedCachePath, stagePath, 'dir');
			strategy = 'symlink';
		} else if (options.mode === 'copy') {
			runCp(
				cpBinary,
				['-p', '-P', '-R', '--', resolvedCachePath, stagePath],
				'copy',
				resolvedCachePath,
				resolvedTarget,
			);
			strategy = 'copy';
		} else {
			if (platform === 'darwin') {
				try {
					runCp(
						cpBinary,
						['-c', '-p', '-P', '-R', '--', resolvedCachePath, stagePath],
						'clonefile',
						resolvedCachePath,
						resolvedTarget,
					);
					strategy = 'clonefile';
				} catch (error) {
					if (!isUnsupportedOrCrossDeviceError(error)) {
						throw error;
					}
					rmSync(stagePath, { recursive: true, force: true });
					runCp(
						cpBinary,
						['-p', '-P', '-R', '--', resolvedCachePath, stagePath],
						'copy',
						resolvedCachePath,
						resolvedTarget,
					);
					strategy = 'copy';
				}
			} else if (platform === 'linux') {
				try {
					runCp(
						'cp',
						['--reflink=always', '-p', '-P', '-R', '--', resolvedCachePath, stagePath],
						'reflink',
						resolvedCachePath,
						resolvedTarget,
					);
					strategy = 'reflink';
				} catch (reflinkError) {
					if (!isUnsupportedOrCrossDeviceError(reflinkError)) {
						throw reflinkError;
					}
					rmSync(stagePath, { recursive: true, force: true });
					try {
						runCp(
							'cp',
							['-al', '--', resolvedCachePath, stagePath],
							'hardlink',
							resolvedCachePath,
							resolvedTarget,
						);
						strategy = 'hardlink';
					} catch (hardlinkError) {
						if (!isUnsupportedOrCrossDeviceError(hardlinkError)) {
							throw hardlinkError;
						}
						rmSync(stagePath, { recursive: true, force: true });
						runCp(
							'cp',
							['-p', '-P', '-R', '--', resolvedCachePath, stagePath],
							'copy',
							resolvedCachePath,
							resolvedTarget,
						);
						strategy = 'copy';
					}
				}
			} else {
				runCp(
					'cp',
					['-p', '-P', '-R', '--', resolvedCachePath, stagePath],
					'copy',
					resolvedCachePath,
					resolvedTarget,
				);
				strategy = 'copy';
			}
		}

		let targetExists = false;
		try {
			lstatSync(resolvedTarget);
			targetExists = true;
		} catch (error) {
			if (getErrnoCode(error) !== 'ENOENT') {
				throw error;
			}
		}

		if (targetExists) {
			// Never chmod before unlinking: hardlinked files share inodes with the read-only cache.
			rmSync(resolvedTarget, { recursive: true, force: true });
		}

		renameSync(stagePath, resolvedTarget);
	} catch (error) {
		rmSync(stagePath, { recursive: true, force: true });
		throw error;
	}

	return { strategy };
}
