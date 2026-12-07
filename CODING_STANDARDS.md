# Coding Standards

## TypeScript & Runtime

- **Node >=22.19 native TypeScript:** Source code uses native TypeScript ESM (`.ts` imports, `import type`, `erasableSyntaxOnly`) so local checkout runs (`node bin/cli.ts`) and Pi extensions (`./index.ts`) work directly with no runtime transpiler. Follow `tsconfig.json` strictly:
  - `strict: true`
  - `erasableSyntaxOnly: true` (no `enum`, no `namespace`, no parameter properties)
  - `verbatimModuleSyntax: true` (always use `import type` for type-only imports)
  - `allowImportingTsExtensions: true` (use `.ts` extensions on relative imports)
- **Compiled CLI for npm distribution:** Because Node blocks native TypeScript stripping inside `node_modules/`, `npm run build` / `prepack` emits compiled JavaScript for `bin` into `dist/` via `tsconfig.build.json` (`rewriteRelativeImportExtensions`).
- **Zero runtime dependencies:** Prefer Node built-ins (`node:*` specifier) and standard system tools (`git`, `cp`). Ask before adding any dependency.
- **Keep modules small and focused:** One responsibility per file under `src/` (`manifest.ts`, `cache.ts`, `materialize.ts`, `sync.ts`, `resolvers/*.ts`).

## Boundaries, Validation & Error Handling

- **Validate once at the boundary:** Parse and validate `.vendor-sources.json`, lockfiles, and CLI arguments at entrypoints. Inside core functions, trust typed inputs without redundant guards or silent fallbacks.
- **Never swallow errors:** Treat only expected absence (e.g. `ENOENT` when a manifest or cache entry does not exist yet) as missing. Surface real `git`, permission, or filesystem errors with actionable context.
- **No shell injection:** Always invoke external binaries (`git`, `cp`, `npm`) with `execFile` / `execFileSync` and an argv array. Never build shell command strings.

## Cache & Filesystem Safety

- **Atomic cache population:** Fetch into a sibling temp directory under `~/.cache/vendor-sources/.tmp/` and `fs.rename` into the final `<host>/<owner>/<repo>@<commit>` path so interrupted runs never leave partial cache entries.
- **Read-only cache files, writable directories:** Apply `0444` to cached files and `0755` to cached directories. This protects the shared cache against accidental writes through Linux ext4 hardlinks (`cp -al`) while still allowing clean removal (`rm -rf` / `fs.rm`).
- **Path containment:** Resolve and verify that target materialization paths stay strictly inside the configured `dir` (default `repos/`) within the workspace root. Never delete paths outside the workspace's materialized vendor directory.

## Pi Extension Conventions

- Keep `index.ts` thin: delegate all business logic to `src/`.
- Do not block Pi startup with slow network clones. Keep `session_start` / `before_agent_start` fast (read `.vendor-sources.json` and `.sync-hash` only; run network fetches on explicit `/vendor-sources sync` or tool invocation).
- Keep injected system prompt text compact and factual (library name, version, path, read-only rule).
- Default to no inline comments unless explaining a non-obvious OS/filesystem invariant.
