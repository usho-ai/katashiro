# signatures

Extract TypeScript declaration signatures (`.d.ts`) from single packages or monorepos for LLM context, API review, and documentation — without mutating the target repository.

## Packages

- `packages/core` (`@org/core`): 4-stage pipeline (`discoverPackages`, `extractSignatures`, `transformDeclaration`, `renderSignatures`)
- `apps/cli` (`@org/cli`): `signatures` CLI

## Usage

```bash
# Extract all declarations across the workspace (JSDoc kept, default text format)
vp run cli

# Extract only public entry-point APIs
vp run cli -- --public --comments jsdoc

# Target specific packages and emit Markdown
vp run cli -- --pkg @org/core --format md

# Split output into one file per package in a directory
vp run cli -- --public --split --format md --out ./signatures-out

# Strip @internal APIs and remove all comments
vp run cli -- --strip-internal --comments none
```

### CLI Options

- `[TARGETS...]`, `--pkg <name-or-path>`: filter by package name or directory (repeatable or comma-separated)
- `--cwd <dir>`: workspace or package directory (default: `process.cwd()`)
- `--scope <all|public>` / `--public`: extract all files or only bundled public entry points (default: `all`)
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
