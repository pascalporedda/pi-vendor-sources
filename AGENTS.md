# AGENTS.md

Read [CODING_STANDARDS.md](CODING_STANDARDS.md) before writing code.

## Project Scope

`pi-vendor-sources` is a zero-runtime-dependency TypeScript ESM package that ships both:

1. A **Pi extension** (`./index.ts`) providing `/vendor-sources`, system prompt injection (`before_agent_start`), a read-only write guard on `repos/**` (`tool_call`), and an optional sync tool.
2. A **standalone cross-harness CLI** (`./bin/cli.ts`, binary `vendor-sources`) usable from `wrt new`, Codex CLI, Claude Code, Cursor, devcontainers, and CI.

Both surfaces share the same core modules under `src/`.

## Architecture Rules

- Keep the core engine (`src/`) completely independent of Pi APIs so `bin/cli.ts` runs standalone on Node >=22.19 with zero Pi host imports.
- Never add runtime npm dependencies without explicit approval. Use Node stdlib (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`) plus `git` and `cp`.
- Host-provided Pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`) belong in `peerDependencies` (`"*"`), never `dependencies`.
- Never execute shell command strings with interpolated user or manifest values. Always use `execFile` / `execFileSync` / `spawnSync` with explicit argument arrays.
- Never mutate files inside `~/.cache/vendor-sources/` in place. Fetch into a temporary directory, strip `.git`, set permissions (`0444` files, `0755` dirs), and atomically rename into place.

## Verification

- Do not add unit test frameworks or committed unit test suites unless explicitly requested.
- Verify changes with:
  - `npm run check` (`tsc --noEmit`)
  - Live CLI execution against a real temp workspace (testing `sync`, `status`, `clean`, `update`, and `rg <pattern> repos/<name>` with `repos/` in `.gitignore`)
  - Live Pi extension smoke test (`pi -e .`) when touching `index.ts`
  - `git diff --check`
- Clean up any temporary test directories before finishing.
