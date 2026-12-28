# pi-vendor-sources

`pi-vendor-sources` materializes pinned, read-only upstream dependency source trees into a gitignored workspace folder from a shared immutable cache so coding agents can grep and read exact library source locally without committing vendored code.

## Why

This project is inspired by ["The One Weird Git Trick That Makes Coding Agents More Effect-ive"](https://effect.website/blog/the-one-weird-git-trick-that-makes-coding-agents-more-effect-ive) on the Effect Blog, which recommends vendoring upstream dependency repos into `repos/` with `git subtree` so coding agents can read real implementations, types, and tests locally instead of guessing from docs or compiled `node_modules`.

Committing vendored repos directly into git creates real friction: Dependabot opens PRs against vendored manifests, code quality tools and GitHub CI scan third-party code, and teams end up maintaining workarounds or daily automations just to keep those checks quiet.

`pi-vendor-sources` gives agents the same local source access without committing third-party code. You commit only a small `.vendor-sources.json` manifest and keep `repos/` in `.gitignore`. Upstream commits are cached once in `~/.cache/vendor-sources/` and materialized locally as read-only workspace files (via copy-on-write clones or hardlinks), with zero git bloat, zero Dependabot noise, and zero CI interference.

## Requirements

- Node.js `>=22.19`
- `git`
- Zero runtime npm dependencies

## Quick Start

1. Ignore the vendor directory in `.gitignore`:

```gitignore
repos/
```

2. Create `.vendor-sources.json` at the repository root:

```json
{
	"dir": "repos",
	"repos": {
		"zod": {
			"repo": "https://github.com/colinhacks/zod.git",
			"ref": "v4.6.7",
			"commit": "b500a2ee95134f81d74da7911d7378dd2853d042"
		}
	}
}
```

`dir` defaults to `"repos"`. Each entry requires `repo` (HTTPS, SSH, SCP-style, or `file://` URL) and a 40-character hexadecimal `commit` SHA; `ref` is optional (used for display and as a fetch fallback if a host blocks fetching by commit SHA directly).

3. Sync and search locally:

```sh
vendor-sources sync
# or from a local checkout:
node bin/cli.ts sync

rg "z.object" repos/zod
```

Because `repos/` is gitignored, `rg <pattern>` skips it by default, while `rg <pattern> repos/<name>` searches the materialized source directly.

## CLI

```text
vendor-sources <command> [options]
```

| Command  | Options                                                                   | Description                                                                        |
| -------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `sync`   | `--mode auto\|copy\|symlink`, `--force`, `--quiet` (`-q`), `--cwd <path>` | Fetch missing commits into the shared cache and materialize entries into `<dir>/`. |
| `status` | `--json`, `--check`, `--cwd <path>`                                       | Show sync state, gitignore status, cache/workspace state, and stale entries.       |
| `clean`  | `--cwd <path>`                                                            | Remove the workspace `<dir>/` directory while keeping the shared cache.            |
| `help`   | `-h`, `--help`                                                            | Show usage help.                                                                   |

Flag details:

- `--mode`: `auto` (default), `copy`, or `symlink`.
- `--force`: re-materialize even when `.sync-hash` matches.
- `--quiet`, `-q`: suppress normal stdout output during `sync` (warnings still print to stderr).
- `--json`: print `status` output as JSON.
- `--check`: exit `0` when `syncState` is `"synced"`, or `1` otherwise.
- `--cwd <path>`: start `.vendor-sources.json` discovery from `<path>` instead of the current working directory.

## Caching & Materialization

- **Shared immutable cache:** Stored in `~/.cache/vendor-sources` (override with `VENDOR_SOURCES_CACHE_DIR`), keyed by repository and commit SHA.
- **Atomic, read-only entries:** Commits are shallow-fetched into `.tmp/`, stripped of `.git/`, set to `0444` for files and `0755` for directories, and atomically renamed into the cache.
- **OS/filesystem fallback (`--mode auto`):** macOS tries APFS copy-on-write clone (`cp -c`) then falls back to `copy`; Linux tries Btrfs/XFS reflink (`cp --reflink=always`), then ext4 hardlinks (`cp -al`), then `copy`. Use `--mode copy` or `--mode symlink` to override.
- **Fast no-op syncs:** `<dir>/.sync-hash` records the mode and manifest hash so unchanged workspaces exit immediately; removed entries are pruned on sync.
- **Upward manifest discovery:** Commands walk upward from `--cwd` (or `process.cwd()`) to find `.vendor-sources.json`, stopping at `.git` or the filesystem root.

## Development

Node 26 is pinned in `.node-version`. Dev tooling uses [Vite+](https://viteplus.dev) (`vp`).

```sh
vp install             # Install dev dependencies
vp check               # Format, lint, and type checks
vp test run            # Run tests
pnpm run build         # Compile CLI into dist/
node bin/cli.ts status # Run CLI directly on Node >=22.19
```

## Roadmap

- **Phase 1 (complete):** Core cache/materialization engine and standalone CLI (`sync`, `status`, `clean`).
- **Phase 2 (planned):** Lockfile resolvers (`npm`/`pnpm`, `Cargo`, `go.mod`) plus `add` and `update` commands.
- **Phase 3 (planned):** Pi extension (`./index.ts`) with `/vendor-sources`, system prompt injection, and a read-only write guard on `repos/**`.

## License

MIT
