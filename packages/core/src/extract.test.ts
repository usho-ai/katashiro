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
});
