import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { extractSignatures } from "./extract.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function createMonorepoFixture(): Promise<string> {
  const root = await makeTempDir("sig-extract-mono-");
  await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);

  const alphaDir = path.join(root, "packages", "alpha");
  await mkdir(path.join(alphaDir, "src"), { recursive: true });
  await writeFile(
    path.join(alphaDir, "package.json"),
    JSON.stringify({
      name: "@fixture/alpha",
      type: "module",
      exports: {
        ".": "./dist/index.js",
      },
    }),
  );
  await writeFile(
    path.join(alphaDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        noEmit: true,
        composite: true,
        incremental: true,
        allowImportingTsExtensions: true,
      },
      include: ["src"],
    }),
  );

  await writeFile(
    path.join(alphaDir, "src", "internal.ts"),
    [
      `// private implementation note`,
      `export interface ReferencedInternalConfig {`,
      `  readonly retries: number;`,
      `}`,
      ``,
      `export function unusedInternalHelper(x: number): number {`,
      `  return x * 2;`,
      `}`,
    ].join("\n"),
  );

  await writeFile(
    path.join(alphaDir, "src", "index.ts"),
    [
      `import type { ReferencedInternalConfig } from "./internal.ts";`,
      ``,
      `// non-jsdoc line comment`,
      `/**`,
      ` * Creates a client with the given config.`,
      ` */`,
      `export function createClient(config: ReferencedInternalConfig): { ok: boolean } {`,
      `  return { ok: config.retries >= 0 };`,
      `}`,
      ``,
      `/** @internal */`,
      `export function secretInternalApi(): void {}`,
    ].join("\n"),
  );

  await writeFile(
    path.join(alphaDir, "src", "index.test.ts"),
    `export const shouldBeExcludedFromTestDts = true;\n`,
  );

  return root;
}

describe("extractSignatures", () => {
  it("extracts all files excluding tests without mutating the target repo", async () => {
    const root = await createMonorepoFixture();
    const alphaDir = path.join(root, "packages", "alpha");
    const beforeEntries = await readdir(alphaDir);

    const result = await extractSignatures({
      cwd: root,
      scope: "all",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    const afterEntries = await readdir(alphaDir);
    expect(afterEntries).toEqual(beforeEntries);

    expect(result.packages).toHaveLength(1);
    const pkg = result.packages[0]!;
    expect(pkg.packageName).toBe("@fixture/alpha");

    const paths = pkg.files.map((f) => f.relativePath);
    expect(paths).toEqual(["packages/alpha/src/index.d.ts", "packages/alpha/src/internal.d.ts"]);

    const indexFile = pkg.files.find((f) => f.relativePath.endsWith("index.d.ts"))!;
    expect(indexFile.content).toContain("Creates a client with the given config.");
    expect(indexFile.content).not.toContain("// non-jsdoc line comment");
    expect(indexFile.content).toContain("secretInternalApi");
  });

  it("respects stripInternal and comment modes", async () => {
    const root = await createMonorepoFixture();

    const stripped = await extractSignatures({
      cwd: root,
      scope: "all",
      comments: "none",
      stripInternal: true,
      clean: true,
    });

    const indexContent = stripped.packages[0]!.files.find((f) =>
      f.relativePath.endsWith("index.d.ts"),
    )!.content;
    expect(indexContent).not.toContain("secretInternalApi");
    expect(indexContent).not.toContain("Creates a client with the given config.");
    expect(indexContent).toContain("createClient");
  });

  it("extracts only public API reachable from entry points in public scope", async () => {
    const root = await createMonorepoFixture();

    const result = await extractSignatures({
      cwd: root,
      scope: "public",
      comments: "jsdoc",
      stripInternal: true,
      clean: true,
    });

    const pkg = result.packages[0]!;
    expect(pkg.files).toHaveLength(1);
    expect(pkg.files[0]!.relativePath).toBe("packages/alpha/src/index.d.ts");
    const content = pkg.files[0]!.content;
    expect(content).toContain("createClient");
    expect(content).toContain("ReferencedInternalConfig");
    expect(content).not.toContain("unusedInternalHelper");
    expect(content).not.toContain("secretInternalApi");
  });

  it("tolerates TypeScript type errors and still emits declarations with a warning", async () => {
    const root = await makeTempDir("sig-extract-err-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "broken-pkg" }));
    await writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: true,
          noEmit: true,
        },
        include: ["src"],
      }),
    );
    await writeFile(
      path.join(root, "src", "index.ts"),
      `export function broken(x: number): string { return x; }\n`,
    );

    const result = await extractSignatures({
      cwd: root,
      scope: "all",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.packages[0]?.files[0]?.content).toContain(
      "export declare function broken(x: number): string;",
    );
  });

  it("works on a package without tsconfig.json", async () => {
    const root = await makeTempDir("sig-extract-notsconfig-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "no-tsconfig" }));
    await writeFile(
      path.join(root, "src", "index.ts"),
      `export function double(n: number): number { return n * 2; }\n`,
    );

    const result = await extractSignatures({
      cwd: root,
      scope: "all",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    expect(result.packages[0]?.files[0]?.content).toContain(
      "export declare function double(n: number): number;",
    );
  });

  it("never writes .d.ts files into the target repo when importing outside package dir", async () => {
    const root = await makeTempDir("sig-extract-cross-");
    await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);

    const tsconfig = JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ["src"],
    });

    const aDir = path.join(root, "packages", "a");
    const bDir = path.join(root, "packages", "b");
    await mkdir(path.join(aDir, "src"), { recursive: true });
    await mkdir(path.join(bDir, "src"), { recursive: true });

    await writeFile(
      path.join(bDir, "package.json"),
      JSON.stringify({ name: "@cross/b", type: "module", exports: { ".": "./dist/index.js" } }),
    );
    await writeFile(path.join(bDir, "tsconfig.json"), tsconfig);
    await writeFile(
      path.join(bDir, "src", "index.ts"),
      `export interface SharedB { readonly id: string; }\nexport function makeB(): SharedB { return { id: "b" }; }\n`,
    );

    await writeFile(
      path.join(aDir, "package.json"),
      JSON.stringify({ name: "@cross/a", type: "module", exports: { ".": "./dist/index.js" } }),
    );
    await writeFile(path.join(aDir, "tsconfig.json"), tsconfig);
    await writeFile(
      path.join(aDir, "src", "index.ts"),
      `import { makeB, type SharedB } from "../../b/src/index.ts";\nexport function wrapB(): SharedB { return makeB(); }\n`,
    );

    const snapshotTree = async (dir: string): Promise<string[]> => {
      const files: string[] = [];
      const walk = async (cur: string): Promise<void> => {
        for (const entry of await readdir(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else {
            files.push(path.relative(dir, full));
          }
        }
      };
      await walk(dir);
      return files.sort();
    };

    const beforeTree = await snapshotTree(root);

    const allResult = await extractSignatures({
      cwd: root,
      packages: ["@cross/a"],
      scope: "all",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    expect(await snapshotTree(root)).toEqual(beforeTree);
    expect(allResult.packages[0]?.files.map((f) => f.relativePath)).toEqual([
      "packages/a/src/index.d.ts",
    ]);

    const publicResult = await extractSignatures({
      cwd: root,
      packages: ["@cross/a"],
      scope: "public",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    expect(await snapshotTree(root)).toEqual(beforeTree);
    const publicContent = publicResult.packages[0]?.files[0]?.content ?? "";
    expect(publicContent).toContain("wrapB");
    expect(publicContent).toContain("SharedB");
  });

  it("bundles a pre-existing .d.ts entry point in public scope", async () => {
    const root = await makeTempDir("sig-extract-dts-entry-");
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "dts-only", types: "./types.d.ts" }),
    );
    await writeFile(
      path.join(root, "types.d.ts"),
      `export interface Prebuilt { readonly ok: boolean; }\n`,
    );

    const result = await extractSignatures({
      cwd: root,
      scope: "public",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    expect(result.warnings).toEqual([]);
    expect(result.packages[0]?.files).toHaveLength(1);
    expect(result.packages[0]?.files[0]?.relativePath).toBe("types.d.ts");
    expect(result.packages[0]?.files[0]?.content).toContain("interface Prebuilt");
  });

  it("never leaks .d.ts into source tree when a package without tsconfig imports a sibling", async () => {
    const root = await makeTempDir("sig-extract-notsconfig-cross-");
    await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);

    const aDir = path.join(root, "packages", "a");
    const bDir = path.join(root, "packages", "b");
    await mkdir(path.join(aDir, "src"), { recursive: true });
    await mkdir(path.join(bDir, "src"), { recursive: true });

    await writeFile(
      path.join(bDir, "package.json"),
      JSON.stringify({ name: "@nots/b", type: "module", exports: { ".": "./src/index.ts" } }),
    );
    await writeFile(
      path.join(bDir, "src", "index.ts"),
      `export interface BType { readonly v: number; }\nexport function getB(): BType { return { v: 1 }; }\n`,
    );

    await writeFile(
      path.join(aDir, "package.json"),
      JSON.stringify({ name: "@nots/a", type: "module", exports: { ".": "./src/index.ts" } }),
    );
    await writeFile(
      path.join(aDir, "src", "index.ts"),
      `import { getB, type BType } from "../../b/src/index.ts";\nexport function useB(): BType { return getB(); }\n`,
    );

    const snapshotTree = async (dir: string): Promise<string[]> => {
      const files: string[] = [];
      const walk = async (cur: string): Promise<void> => {
        for (const entry of await readdir(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else {
            files.push(path.relative(dir, full));
          }
        }
      };
      await walk(dir);
      return files.sort();
    };

    const beforeTree = await snapshotTree(root);

    const result = await extractSignatures({
      cwd: root,
      packages: ["@nots/a"],
      scope: "all",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    expect(await snapshotTree(root)).toEqual(beforeTree);
    expect(result.packages[0]?.files.map((f) => f.relativePath)).toEqual([
      "packages/a/src/index.d.ts",
    ]);
    expect(result.packages[0]?.files[0]?.content).toContain("useB");
  });

  it("extracts only used exports and transitive types in used scope and handles stale imports", async () => {
    const root = await makeTempDir("sig-extract-used-");
    await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);

    const tsconfig = JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ["src"],
    });

    const coreDir = path.join(root, "packages", "core");
    const appDir = path.join(root, "packages", "app");
    const unusedDir = path.join(root, "packages", "unused");
    await mkdir(path.join(coreDir, "src"), { recursive: true });
    await mkdir(path.join(appDir, "src"), { recursive: true });
    await mkdir(path.join(unusedDir, "src"), { recursive: true });

    await writeFile(
      path.join(coreDir, "package.json"),
      JSON.stringify({ name: "@used/core", type: "module", exports: { ".": "./dist/index.js" } }),
    );
    await writeFile(path.join(coreDir, "tsconfig.json"), tsconfig);
    await writeFile(
      path.join(coreDir, "src", "index.ts"),
      [
        `export interface TransitiveArg { readonly id: string; }`,
        `export function usedFn(arg: TransitiveArg): boolean { return arg.id.length > 0; }`,
        `export function unusedFn(): number { return 42; }`,
      ].join("\n"),
    );

    await writeFile(
      path.join(appDir, "package.json"),
      JSON.stringify({ name: "@used/app", type: "module" }),
    );
    await writeFile(path.join(appDir, "tsconfig.json"), tsconfig);
    await writeFile(
      path.join(appDir, "src", "index.ts"),
      `import { usedFn, staleMissingSymbol } from "@used/core";\nexport { usedFn, staleMissingSymbol };\n`,
    );

    await writeFile(
      path.join(unusedDir, "package.json"),
      JSON.stringify({ name: "@used/unused", type: "module" }),
    );
    await writeFile(path.join(unusedDir, "tsconfig.json"), tsconfig);
    await writeFile(path.join(unusedDir, "src", "index.ts"), `export const lonely = 1;\n`);

    const result = await extractSignatures({
      cwd: root,
      scope: "used",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    const corePkg = result.packages.find((p) => p.packageName === "@used/core");
    expect(corePkg?.usage).toEqual({
      usedBy: ["@used/app"],
      subpaths: {
        ".": {
          kind: "named",
          names: ["staleMissingSymbol", "usedFn"],
          usedBy: ["@used/app"],
        },
      },
    });
    const coreContent = corePkg?.files[0]?.content ?? "";
    expect(coreContent).toContain("usedFn");
    expect(coreContent).toContain("TransitiveArg");
    expect(coreContent).not.toContain("unusedFn");

    expect(result.warnings).toContainEqual(
      expect.stringContaining('missing symbol "staleMissingSymbol"'),
    );

    const unusedPkg = result.packages.find((p) => p.packageName === "@used/unused");
    expect(unusedPkg?.files).toEqual([]);
    expect(unusedPkg?.usage).toEqual({ usedBy: [], subpaths: {} });

    // Also works when invoked from inside a nested workspace member directory
    const nestedResult = await extractSignatures({
      cwd: path.join(appDir, "src"),
      scope: "used",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });
    const nestedCore = nestedResult.packages.find((p) => p.packageName === "@used/core");
    expect(nestedCore?.files[0]?.relativePath).toBe("packages/core/src/index.d.ts");
    expect(nestedCore?.files[0]?.content).toContain("usedFn");
  });

  it("extracts syntax-level skeletons including nested methods and tsx files", async () => {
    const root = await makeTempDir("sig-extract-skeleton-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "skel-pkg" }));
    await writeFile(
      path.join(root, "src", "mod.ts"),
      [
        `// line comment`,
        `/** Public helper */`,
        `function unexportedHelper(x: number): number {`,
        `  // inner comment`,
        `  return x + 1;`,
        `}`,
        `/** @internal */`,
        `export function secret(): void {`,
        `  console.log("secret");`,
        `}`,
        `export const exprArrow = (n: number): number => n * 2;`,
        `export const obj = register({`,
        `  run(input: string) {`,
        `    const temp = input.trim();`,
        `    return temp;`,
        `  },`,
        `});`,
        `export class Service {`,
        `  static {`,
        `    const init = true;`,
        `  }`,
        `  constructor(public readonly name: string) {`,
        `    console.log(name);`,
        `  }`,
        `  get label(): string {`,
        `    return this.name;`,
        `  }`,
        `}`,
      ].join("\n"),
    );
    await writeFile(
      path.join(root, "src", "view.tsx"),
      `export function View({ title }: { title: string }) {\n  return <div>{title}</div>;\n}\n`,
    );

    const result = await extractSignatures({
      cwd: root,
      scope: "all",
      emit: "skeleton",
      comments: "jsdoc",
      stripInternal: true,
      clean: true,
    });

    expect(result.emit).toBe("skeleton");
    const modContent = result.packages[0]?.files.find((f) =>
      f.relativePath.endsWith("mod.ts"),
    )?.content;
    expect(modContent).toContain("/** Public helper */");
    expect(modContent).toContain("function unexportedHelper(x: number): number {}");
    expect(modContent).not.toContain("// line comment");
    expect(modContent).not.toContain("// inner comment");
    expect(modContent).not.toContain("secret");
    expect(modContent).toContain("export const exprArrow = (n: number): number => {};");
    expect(modContent).toContain("run(input: string) {}");
    expect(modContent).toContain("static {}");
    expect(modContent).toContain("constructor(public readonly name: string) {}");
    expect(modContent).toContain("get label(): string {}");

    const tsxContent = result.packages[0]?.files.find((f) =>
      f.relativePath.endsWith("view.tsx"),
    )?.content;
    expect(tsxContent).toBe("export function View({ title }: { title: string }) {}");

    await expect(
      extractSignatures({
        cwd: root,
        scope: "public",
        emit: "skeleton",
        comments: "jsdoc",
        stripInternal: false,
        clean: true,
      }),
    ).rejects.toThrow(/emit "skeleton" is only supported with scope "all" or "exports"/);

    await expect(
      extractSignatures({
        cwd: root,
        scope: "exports",
        emit: "dts",
        comments: "jsdoc",
        stripInternal: false,
        clean: true,
      }),
    ).rejects.toThrow(/scope "exports" is only supported with emit "skeleton"/);
  });

  it("extracts only exported skeletons and omits files with zero exports in skeleton exports scope", async () => {
    const root = await makeTempDir("sig-extract-skeleton-exports-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "skel-exports" }));
    await writeFile(
      path.join(root, "src", "api.ts"),
      [
        `type Helper = string;`,
        `type Unused = number;`,
        `function secret() { return 1; }`,
        `export function run(input: Helper): number { return secret() + input.length; }`,
      ].join("\n"),
    );
    await writeFile(
      path.join(root, "src", "internal-only.ts"),
      `const localOnly = 123;\nfunction helperOnly() { return localOnly; }\n`,
    );

    const result = await extractSignatures({
      cwd: root,
      scope: "exports",
      emit: "skeleton",
      comments: "none",
      stripInternal: false,
      clean: true,
    });

    expect(result.scope).toBe("exports");
    expect(result.emit).toBe("skeleton");
    expect(result.warnings).toEqual([]);
    expect(result.packages[0]?.files.map((f) => f.relativePath)).toEqual(["src/api.ts"]);
    const content = result.packages[0]?.files[0]?.content ?? "";
    expect(content).toContain("type Helper = string;");
    expect(content).toContain("export function run(input: Helper): number {}");
    expect(content).not.toContain("Unused");
    expect(content).not.toContain("secret");

    const apiFile = result.packages[0]?.files[0];
    expect(apiFile?.declarations.map((d) => d.name)).toEqual(["Helper", "run"]);
    expect(apiFile?.declarations[1]?.source).toEqual({
      path: "src/api.ts",
      range: { start: { line: 4, column: 1 }, end: { line: 4, column: 79 } },
    });
    expect(apiFile?.exports).toEqual([
      {
        kind: "local",
        exportName: "run",
        localName: "run",
        declarationId: apiFile?.declarations[1]?.id,
      },
    ]);

    const dtsResult = await extractSignatures({
      cwd: root,
      scope: "all",
      emit: "dts",
      comments: "none",
      stripInternal: false,
      clean: true,
    });
    const dtsApiFile = dtsResult.packages[0]?.files.find((f) =>
      f.relativePath.endsWith("api.d.ts"),
    );
    expect(dtsApiFile?.declarations.some((d) => d.name === "run" && d.source === null)).toBe(true);
    expect(dtsApiFile?.exports.some((e) => e.kind === "local" && e.exportName === "run")).toBe(
      true,
    );
  });

  it("records a warning and skips unparseable files in skeleton mode", async () => {
    const root = await makeTempDir("sig-extract-skeleton-parse-err-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "broken-skel" }));
    await writeFile(
      path.join(root, "src", "good.ts"),
      `export const ok = (n: number): number => n + 1;\n`,
    );
    await writeFile(path.join(root, "src", "bad.ts"), `export function broken( { return 1; }\n`);

    const result = await extractSignatures({
      cwd: root,
      scope: "all",
      emit: "skeleton",
      comments: "jsdoc",
      stripInternal: false,
      clean: true,
    });

    expect(result.packages[0]?.files.map((f) => f.relativePath)).toEqual(["src/good.ts"]);
    expect(result.packages[0]?.files[0]?.content).toBe(
      "export const ok = (n: number): number => {};",
    );
    expect(result.packages[0]?.warnings).toContainEqual(
      expect.stringContaining("broken-skel: failed to parse src/bad.ts:"),
    );
    expect(result.warnings).toContainEqual(
      expect.stringContaining("broken-skel: failed to parse src/bad.ts:"),
    );
  });
});
