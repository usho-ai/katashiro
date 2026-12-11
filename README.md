# signatures

TypeScript declarations and syntax skeletons from any package or monorepo, straight to stdout.

`signatures` extracts `.d.ts` declarations or stripped source skeletons so you can give LLMs type information or review exported APIs without writing build output into the target repo. Test files (`*.test.*`, `*.spec.*`) are excluded automatically.

## Quick start

```bash
# Whole workspace (.d.ts, JSDoc kept)
vp run cli

# Public exports only (bundled per entry point)
vp run cli -- --public

# Only APIs actually imported by other workspace packages
vp run cli -- --scope used

# Filter to what one consumer uses
vp run cli -- --used-by @org/cli --format json

# Syntax skeleton without running tsc (function bodies stripped, locals kept)
vp run cli -- --emit skeleton --pkg @org/core

# Target another repo
vp run cli -- --cwd /path/to/repo --public

# One Markdown file per package (pass an absolute path under `vp run cli`)
vp run cli -- --public --split --format md -o "$PWD/out"
```

> Note: `vp run cli` runs from `apps/cli`, so relative paths passed to `-o` or positional targets resolve from `apps/cli`. Use absolute paths (e.g. `"$PWD/out"`) or run `node apps/cli/dist/index.js` directly from your repo root.

## Options

| Option                               | Default       | Description                                                                                                                                              |
| ------------------------------------ | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[TARGETS...]`, `--pkg <name\|path>` | all packages  | Filter by package name or path (repeatable or comma-separated; pass `.` for only the current package)                                                    |
| `--cwd <dir>`                        | current dir   | Starting directory; walks up to find the workspace root                                                                                                  |
| `--scope <all\|public\|used>`        | `all`         | `all` source files, `public` bundled entry points, or `used` exports imported by workspace consumers (`--public` = `--scope public`)                     |
| `--used-by <name\|path>`             | all consumers | Restrict `--scope used` to specific consumers (repeatable or comma-separated; implies `--scope used`, conflicts with `--public` / `--scope all\|public`) |
| `--emit <dts\|skeleton>`             | `dts`         | Compiler `.d.ts` output (`dts`) or `oxc-parser` syntax skeleton (`skeleton`, requires `--scope all`)                                                     |
| `--comments <all\|jsdoc\|none>`      | `jsdoc`       | Comment preservation mode                                                                                                                                |
| `--strip-internal`                   | `false`       | Drop `@internal` declarations                                                                                                                            |
| `--[no-]clean`                       | `true`        | Strip triple-slash directives, empty `export {};`, and extra blank lines                                                                                 |
| `--layout <single\|split>`           | `single`      | Single output or one file per package (`--split` = `--layout split`, requires `-o <dir>`)                                                                |
| `--format <text\|md\|json>`          | `text`        | Output format                                                                                                                                            |
| `-o, --out <path>`                   | stdout        | Output file (`single`) or directory (`split`)                                                                                                            |
| `--compiler <path>`                  | auto          | Explicit `tsc` / `tsgo` binary (auto prefers nearest `tsgo`, then `tsc`; ignored in `skeleton` mode)                                                     |

## Packages

- `packages/find-workspace-root` (`@org/find-workspace-root`): upward workspace root discovery for pnpm, yarn, npm, bun, deno, and lerna (`findWorkspaceRoot`, `resolveWorkspacePackageDirs`)
- `packages/core` (`@org/core`): `discoverPackages`, `collectUsage`, `extractSignatures`, `transformDeclaration`, `transformSkeleton`, `renderSignatures`
- `apps/cli` (`@org/cli`): the `signatures` CLI

## Development

```bash
vp install
vp run ready
```
