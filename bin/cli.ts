#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { getErrorMessage } from '../src/errors.ts';
import { findWorkspaceRoot } from '../src/manifest.ts';
import { isMaterializeMode, type MaterializeMode } from '../src/materialize.ts';
import { cleanWorkspace, getStatus, syncWorkspace, type SyncProgressEvent } from '../src/sync.ts';

const USAGE = `Usage: vendor-sources <command> [options]

Commands:
  sync [--mode auto|copy|symlink] [--force] [--quiet|-q] [--cwd <path>]
      Materialize vendored repos from .vendor-sources.json
  status [--json] [--check] [--cwd <path>]
      Show cache, workspace, and gitignore status
  clean [--cwd <path>]
      Remove the workspace vendor directory (keeps shared cache)
  help
      Show this help message

Options:
  -h, --help
      Show this help message`;

function pluralize(count: number, singular: string, plural: string): string {
	return count === 1 ? singular : plural;
}

function resolveWorkspaceDir(cwd?: string): string {
	if (cwd !== undefined && cwd.trim().length === 0) {
		throw new Error('Invalid --cwd value: path must be non-empty.');
	}
	return findWorkspaceRoot(cwd ?? process.cwd());
}

async function runSync(args: string[]): Promise<void> {
	const { values } = parseArgs({
		args,
		options: {
			mode: { type: 'string' },
			force: { type: 'boolean', default: false },
			quiet: { type: 'boolean', short: 'q', default: false },
			cwd: { type: 'string' },
			help: { type: 'boolean', short: 'h', default: false },
		},
		allowPositionals: false,
		strict: true,
	});

	if (values.help) {
		console.log(USAGE);
		return;
	}

	let mode: MaterializeMode = 'auto';
	if (values.mode !== undefined) {
		if (!isMaterializeMode(values.mode)) {
			throw new Error(`Invalid --mode "${values.mode}". Expected one of: auto, copy, symlink.`);
		}
		mode = values.mode;
	}

	const workspaceDir = resolveWorkspaceDir(values.cwd);
	const onProgress = values.quiet
		? undefined
		: (event: SyncProgressEvent) => {
				if (event.phase === 'fetch-start') {
					console.error(`Fetching ${event.name} @ ${event.commit.slice(0, 12)}...`);
				}
			};

	const result = await syncWorkspace(workspaceDir, {
		mode,
		force: values.force,
		...(onProgress !== undefined ? { onProgress } : {}),
	});

	if (!values.quiet) {
		if (result.skipped) {
			const noun = pluralize(result.repos.length, 'repo', 'repos');
			console.log(
				`Already up to date (${result.repos.length} ${noun} in ${result.dir}/, ${result.durationMs}ms).`,
			);
		} else {
			for (const repo of result.repos) {
				const sourceLabel = repo.fetched ? 'fetched' : 'cached';
				console.log(
					`  ${repo.name} @ ${repo.commit.slice(0, 12)} (${sourceLabel}, ${repo.strategy})`,
				);
			}

			if (result.pruned.length > 0) {
				const entryNoun = pluralize(result.pruned.length, 'entry', 'entries');
				console.log(
					`Pruned ${result.pruned.length} stale ${entryNoun}: ${result.pruned.join(', ')}`,
				);
			}

			const repoNoun = pluralize(result.repos.length, 'repo', 'repos');
			console.log(
				`Synced ${result.repos.length} ${repoNoun} into ${result.dir}/ (mode: ${result.mode}, ${result.durationMs}ms).`,
			);
		}
	}

	if (result.warning) {
		console.error(`Warning: ${result.warning}`);
	}
}

function runStatus(args: string[]): void {
	const { values } = parseArgs({
		args,
		options: {
			json: { type: 'boolean', default: false },
			check: { type: 'boolean', default: false },
			cwd: { type: 'string' },
			help: { type: 'boolean', short: 'h', default: false },
		},
		allowPositionals: false,
		strict: true,
	});

	if (values.help) {
		console.log(USAGE);
		return;
	}

	const workspaceDir = resolveWorkspaceDir(values.cwd);
	const status = getStatus(workspaceDir);

	if (values.check) {
		process.exitCode = status.syncState === 'synced' ? 0 : 1;
	}

	if (values.json) {
		console.log(JSON.stringify(status, null, 2));
		return;
	}

	const modeSuffix = status.recordedMode ? ` (mode: ${status.recordedMode})` : '';
	const gitignoreSuffix =
		status.gitignoreStatus === 'not-ignored' ? ` (add "${status.dir}/" to .gitignore)` : '';

	console.log(`Vendor dir: ${status.dir}/`);
	console.log(`Sync state: ${status.syncState}${modeSuffix}`);
	console.log(`Gitignore: ${status.gitignoreStatus}${gitignoreSuffix}`);

	if (status.repos.length === 0) {
		console.log('Repos: none');
	} else {
		console.log('Repos:');
		for (const repo of status.repos) {
			const refPart = repo.ref ? ` (${repo.ref})` : '';
			const cacheLabel = repo.cached ? 'cached' : 'missing';
			console.log(
				`  ${repo.name}  ${repo.commit.slice(0, 12)}${refPart}  cache:${cacheLabel}  workspace:${repo.workspace}`,
			);
		}
	}

	if (status.staleEntries.length > 0) {
		console.log(`Stale entries: ${status.staleEntries.join(', ')}`);
	}
}

function runClean(args: string[]): void {
	const { values } = parseArgs({
		args,
		options: {
			cwd: { type: 'string' },
			help: { type: 'boolean', short: 'h', default: false },
		},
		allowPositionals: false,
		strict: true,
	});

	if (values.help) {
		console.log(USAGE);
		return;
	}

	const workspaceDir = resolveWorkspaceDir(values.cwd);
	const result = cleanWorkspace(workspaceDir);
	if (result.removed) {
		console.log(`Removed ${result.dir}/`);
	} else {
		console.log(`Nothing to clean (${result.dir}/ does not exist).`);
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.length === 0) {
		console.error(USAGE);
		process.exitCode = 1;
		return;
	}

	const [command, ...rest] = args;

	if (command === '--help' || command === '-h') {
		if (rest.length > 0) {
			throw new Error(`Unexpected arguments after ${command}: ${rest.join(' ')}`);
		}
		console.log(USAGE);
		return;
	}

	if (command === 'help') {
		if (rest.length > 0) {
			throw new Error(`Unexpected arguments after help: ${rest.join(' ')}`);
		}
		console.log(USAGE);
		return;
	}

	switch (command) {
		case 'sync':
			await runSync(rest);
			return;
		case 'status':
			runStatus(rest);
			return;
		case 'clean':
			runClean(rest);
			return;
		default:
			if (command.startsWith('-')) {
				throw new Error(`Unknown option "${command}". Run "vendor-sources --help" for usage.`);
			}
			throw new Error(`Unknown command "${command}". Run "vendor-sources --help" for usage.`);
	}
}

main().catch((error: unknown) => {
	console.error(`Error: ${getErrorMessage(error)}`);
	process.exitCode = 1;
});
