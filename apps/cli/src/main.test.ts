import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runTestCommand } from "hacksh/testing";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { main } from "./main.ts";

const tempDirs: string[] = [];

async function makeFixtureRepo(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "sig-cli-fixture-"));
  tempDirs.push(root);

  await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);

  const pkgDir = path.join(root, "packages", "math");
  await mkdir(path.join(pkgDir, "src"), { recursive: true });
  await writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@demo/math",
      type: "module",
      exports: { ".": "./dist/index.js" },
    }),
  );
  await writeFile(
    path.join(pkgDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ["src"],
    }),
  );
  await writeFile(
    path.join(pkgDir, "src", "internal.ts"),
    `export function secretHelper(n: number): number { return n + 1; }\n`,
  );
  await writeFile(
    path.join(pkgDir, "src", "index.ts"),
    [
      `import { secretHelper } from "./internal.ts";`,
      `/** Adds two numbers. */`,
      `export function add(a: number, b: number): number {`,
      `  return secretHelper(a) + b - 1;`,
      `}`,
    ].join("\n"),
  );

  return root;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("signatures CLI", () => {
  it("prints text signatures to stdout by default", async () => {
    const root = await makeFixtureRepo();
    const result = await runTestCommand(main, ["--cwd", root, "--public"]);

    expect(result.exitCode).toBe(0);
    const textOutput = result.events
      .filter((e) => e.type === "output" && e.kind === "text")
      .map((e) => (e.type === "output" && e.kind === "text" ? e.text : ""))
      .join("");

    expect(textOutput).toContain("// === packages/math/src/index.d.ts ===");
    expect(textOutput).toContain("/** Adds two numbers. */");
    expect(textOutput).toContain("export declare function add(a: number, b: number): number;");
    expect(textOutput).not.toContain("secretHelper");
  });

  it("writes split markdown files to --out directory", async () => {
    const root = await makeFixtureRepo();
    const outDir = path.join(root, "out-docs");
    const result = await runTestCommand(main, [
      "--cwd",
      root,
      "--split",
      "--format",
      "md",
      "--comments",
      "none",
      "-o",
      outDir,
    ]);

    expect(result.exitCode).toBe(0);
    const content = await readFile(path.join(outDir, "demo__math.md"), "utf8");
    expect(content).toContain("# @demo/math");
    expect(content).toContain("## `packages/math/src/index.d.ts`");
    expect(content).not.toContain("Adds two numbers.");
  });

  it("exits with code 2 when --split is used without --out", async () => {
    const root = await makeFixtureRepo();
    const result = await runTestCommand(main, ["--cwd", root, "--split"]);
    expect(result.exitCode).toBe(2);
  });

  it("exits with code 1 when a target package does not exist", async () => {
    const root = await makeFixtureRepo();
    const result = await runTestCommand(main, ["--cwd", root, "--pkg", "missing-pkg"]);
    expect(result.exitCode).toBe(1);
  });

  it("exits with code 1 when the compiler fails for every package", async () => {
    const root = await makeFixtureRepo();
    const result = await runTestCommand(main, ["--cwd", root, "--compiler", "/usr/bin/false"]);
    expect(result.exitCode).toBe(1);
  });
});
