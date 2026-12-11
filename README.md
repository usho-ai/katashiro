# signatures

Extract TypeScript declaration signatures (`.d.ts`) or syntax-level skeletons from single packages or monorepos for LLM context, API review, and documentation — without mutating the target repository.

## Packages

- `packages/find-workspace-root` (`@org/find-workspace-root`): multi-PM workspace root discovery (`findWorkspaceRoot`, `resolveWorkspacePackageDirs`)
- `packages/core` (`@org/core`): `discoverPackages`, `collectUsage`, `extractSignatures`, `transformDeclaration`, `transformSkeleton`, `renderSignatures`
- `apps/cli` (`@org/cli`): `signatures` CLI

## Usage

```bash
# Extract all declarations across the workspace (JSDoc kept, default text format)
vp run cli

# Extract only public entry-point APIs
vp run cli -- --public --comments jsdoc

# Extract only APIs actually imported by other workspace packages
vp run cli -- --scope used

# Restrict --scope used to specific consumer packages (implies --scope used)
vp run cli -- --used-by @org/cli --format json

# Fast syntax-level skeleton (strips block bodies via oxc-parser, no typechecker)
vp run cli -- --emit skeleton --pkg @org/core

# Target specific packages and emit Markdown
vp run cli -- --pkg @org/core --format md

# Split output into one file per package in a directory
vp run cli -- --public --split --format md --out ./signatures-out

# Strip @internal APIs and remove all comments
vp run cli -- --strip-internal --comments none
```

### CLI Options

- `[TARGETS...]`, `--pkg <name-or-path>`: filter by package name or directory (repeatable or comma-separated)
- `--cwd <dir>`: starting directory (default: `process.cwd()`); when inside a workspace member, the workspace root is discovered upward automatically (pass `.` as a target to extract only the current package)
- `--scope <all|public|used>` / `--public`: extract all files, bundled public entry points, or only APIs used by workspace consumers (default: `all`)
- `--used-by <name-or-path>`: filter `--scope used` consumers (repeatable or comma-separated; implies `--scope used`)
- `--emit <dts|skeleton>`: compiler `.d.ts` emission (`dts`, default) or fast syntax-level body stripping (`skeleton`, requires `--scope all`)
- `--comments <all|jsdoc|none>`: comment preservation mode (default: `jsdoc`)
- `--strip-internal`: omit `@internal` declarations
- `--[no-]clean`: strip triple-slash directives, empty `export {};`, and extra blank lines (default: `true`)
- `--layout <single|split>` / `--split`: single stream/file or one file per package (default: `single`)
- `--format <text|md|json>`: output format (default: `text`)
- `-o, --out <path>`: output file (`single`) or directory (`split`)
- `--compiler <path>`: explicit `tsc` / `tsgo` binary path

## Development

```bash
vp install
vp check
vp run ready
```
