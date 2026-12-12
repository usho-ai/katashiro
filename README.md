# katashiro

TypeScript declarations and syntax skeletons from any package or monorepo, straight to stdout.

`katashiro` (`@katashiro/cli`) extracts `.d.ts` declarations or stripped source skeletons so you can give LLMs type information or review exported APIs without writing build output into the target repo. Test files (`*.test.*`, `*.spec.*`) are excluded automatically.

## Quick start

```bash
# Whole workspace (.d.ts, JSDoc kept)
katashiro

# Public exports only (bundled per entry point)
katashiro --public

# Only APIs actually imported by other workspace packages
katashiro --scope used

# Filter to what one consumer uses
katashiro --used-by @katashiro/cli --format json

# Syntax skeleton without running tsc (function bodies stripped, locals kept)
katashiro --emit skeleton --pkg @katashiro/core

# Target another repo
katashiro --cwd /path/to/repo --public

# One Markdown file per package
katashiro --public --split --format md -o ./out
```

When developing inside this repository, you can invoke the local CLI via `vp run cli -- <args>`.

> Note: `vp run cli` runs from `apps/cli`, so relative paths passed to `-o` or positional targets resolve from `apps/cli`. Use absolute paths (e.g. `"$PWD/out"`) or run `node apps/cli/dist/index.js` directly from your repo root.

## LLM context & intuitiveness testing recipes

```bash
# Inferred public API contract (comments stripped, JSON for tooling/LLMs)
katashiro --public --comments none --format json

# Per-file syntax skeleton (comments stripped, JSON for tooling/LLMs)
katashiro --emit skeleton --comments none --format json

# Exported syntax skeleton only (unexported helpers/imports pruned)
katashiro --emit skeleton --scope exports --comments none --format json
```

## Extraction contract

- `dts` (`--emit dts`, default): declaration output produced by the TypeScript compiler, including inferred types.
- `skeleton` (`--emit skeleton`): syntax-level skeleton produced by `oxc-parser` where function bodies (including expression-bodied arrows) and `static` blocks are replaced with `{}`. Default parameter values, class field initializers, and constant initializers remain as written; `skeleton` does not guarantee complete implementation hiding or type equivalence.
- `--scope exports` (`--emit skeleton` only): keeps each file's `export` statements and the same-file declarations/imports referenced by their remaining syntax; does not resolve cross-file re-exports or guarantee type-checkability.
- `--public` (`--scope public`): bundled `.d.ts` per package entry point.

## Options

| Option                                 | Default       | Description                                                                                                                                                                                          |
| -------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[TARGETS...]`, `--pkg <name\|path>`   | all packages  | Filter by package name or path (repeatable or comma-separated; pass `.` for only the current package)                                                                                                |
| `--cwd <dir>`                          | current dir   | Starting directory; walks up to find the workspace root                                                                                                                                              |
| `--scope <all\|exports\|public\|used>` | `all`         | `all` source files, `exports` per-file exported skeletons (`--emit skeleton` only), `public` bundled entry points, or `used` exports imported by workspace consumers (`--public` = `--scope public`) |
| `--used-by <name\|path>`               | all consumers | Restrict `--scope used` to specific consumers (repeatable or comma-separated; implies `--scope used`, conflicts with `--public` / `--scope all\|exports\|public`)                                    |
| `--emit <dts\|skeleton>`               | `dts`         | Compiler `.d.ts` output (`dts`) or `oxc-parser` syntax skeleton (`skeleton`, supports `--scope all\|exports`)                                                                                        |
| `--comments <all\|jsdoc\|none>`        | `jsdoc`       | Comment preservation mode                                                                                                                                                                            |
| `--strip-internal`                     | `false`       | Drop `@internal` declarations                                                                                                                                                                        |
| `--[no-]clean`                         | `true`        | Strip triple-slash directives, empty `export {};`, and extra blank lines                                                                                                                             |
| `--layout <single\|split>`             | `single`      | Single output or one file per package (`--split` = `--layout split`, requires `-o <dir>`)                                                                                                            |
| `--format <text\|md\|json>`            | `text`        | Output format                                                                                                                                                                                        |
| `-o, --out <path>`                     | stdout        | Output file (`single`) or directory (`split`)                                                                                                                                                        |
| `--compiler <path>`                    | auto          | Explicit `tsc` / `tsgo` binary (auto prefers nearest `tsgo`, then `tsc`; ignored in `skeleton` mode)                                                                                                 |

## Packages

- `packages/find-workspace-root` (`@katashiro/find-workspace-root`): upward workspace root discovery for pnpm, yarn, npm, bun, deno, and lerna (`findWorkspaceRoot`, `resolveWorkspacePackageDirs`)
- `packages/core` (`@katashiro/core`): `discoverPackages`, `collectUsage`, `extractSignatures`, `transformDeclaration`, `transformSkeleton`, `renderSignatures`
- `apps/cli` (`@katashiro/cli`): the `katashiro` CLI

## Development

```bash
vp install
vp run ready
```
