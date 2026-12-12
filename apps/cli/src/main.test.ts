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

describe("katashiro CLI", () => {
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

  it("extracts skeleton output with --emit skeleton", async () => {
    const root = await makeFixtureRepo();
    const result = await runTestCommand(main, ["--cwd", root, "--emit", "skeleton"]);
    expect(result.exitCode).toBe(0);
    const textOutput = result.events
      .filter((e) => e.type === "output" && e.kind === "text")
      .map((e) => (e.type === "output" && e.kind === "text" ? e.text : ""))
      .join("");
    expect(textOutput).toContain("export function add(a: number, b: number): number {}");
    expect(textOutput).not.toContain("secretHelper(a)");
  });

  it("writes split text skeleton files with .ts extension", async () => {
    const root = await makeFixtureRepo();
    const outDir = path.join(root, "out-skeleton");
    const result = await runTestCommand(main, [
      "--cwd",
      root,
      "--emit",
      "skeleton",
      "--split",
      "--format",
      "text",
      "-o",
      outDir,
    ]);

    expect(result.exitCode).toBe(0);
    const content = await readFile(path.join(outDir, "demo__math.ts"), "utf8");
    expect(content).toContain("// === packages/math/src/index.ts ===");
    expect(content).toContain("export function add(a: number, b: number): number {}");
  });

  it("exits with code 1 when all skeleton files fail to parse", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sig-cli-bad-skel-"));
    tempDirs.push(root);
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "broken-skel" }));
    await writeFile(path.join(root, "src", "broken.ts"), `export function broken( { return 1; }\n`);

    const result = await runTestCommand(main, ["--cwd", root, "--emit", "skeleton"]);
    expect(result.exitCode).toBe(1);
  });

  it("supports --scope used, --used-by, zero-usage exit 0, and JSON usage metadata", async () => {
    const root = await makeFixtureRepo();
    const appDir = path.join(root, "packages", "app");
    await mkdir(path.join(appDir, "src"), { recursive: true });
    await writeFile(path.join(appDir, "package.json"), JSON.stringify({ name: "@demo/app" }));
    await writeFile(
      path.join(appDir, "src", "index.ts"),
      `import { add } from "@demo/math";\nexport const sum = add(1, 2);\n`,
    );

    const usedResult = await runTestCommand(main, [
      "--cwd",
      root,
      "--used-by",
      "@demo/app",
      "--format",
      "json",
    ]);
    expect(usedResult.exitCode).toBe(0);
    const jsonText = usedResult.events
      .filter((e) => e.type === "output" && e.kind === "text")
      .map((e) => (e.type === "output" && e.kind === "text" ? e.text : ""))
      .join("");
    const parsed: unknown = JSON.parse(jsonText);
    expect(parsed).toMatchObject({
      schemaVersion: 1,
      scope: "used",
      emit: "dts",
    });
    expect(jsonText).toContain(`"@demo/app"`);

    const zeroUsage = await runTestCommand(main, [
      "--cwd",
      root,
      "--scope",
      "used",
      "--pkg",
      "@demo/app",
    ]);
    expect(zeroUsage.exitCode).toBe(0);
  });

  it("supports --emit skeleton --scope exports and exits 0 on zero-export packages", async () => {
    const root = await makeFixtureRepo();
    const res = await runTestCommand(main, [
      "--cwd",
      root,
      "--emit",
      "skeleton",
      "--scope",
      "exports",
    ]);
    expect(res.exitCode).toBe(0);
    const textOutput = res.events
      .filter((e) => e.type === "output" && e.kind === "text")
      .map((e) => (e.type === "output" && e.kind === "text" ? e.text : ""))
      .join("");
    expect(textOutput).toContain("export function add(a: number, b: number): number {}");
    expect(textOutput).not.toContain(`import { secretHelper }`);

    const emptyRoot = await mkdtemp(path.join(os.tmpdir(), "sig-cli-no-exports-"));
    tempDirs.push(emptyRoot);
    await mkdir(path.join(emptyRoot, "src"), { recursive: true });
    await writeFile(path.join(emptyRoot, "package.json"), JSON.stringify({ name: "no-exports" }));
    await writeFile(
      path.join(emptyRoot, "src", "internal.ts"),
      `const x = 1;\nfunction local() { return x; }\n`,
    );

    const emptyRes = await runTestCommand(main, [
      "--cwd",
      emptyRoot,
      "--emit",
      "skeleton",
      "--scope",
      "exports",
    ]);
    expect(emptyRes.exitCode).toBe(0);
    const emptyText = emptyRes.events
      .filter((e) => e.type === "output" && e.kind === "text")
      .map((e) => (e.type === "output" && e.kind === "text" ? e.text : ""))
      .join("");
    expect(emptyText).toBe("");
  });

  it("emits schemaVersion, declarations, exports, and source anchors in skeleton JSON output", async () => {
    const root = await makeFixtureRepo();
    const res = await runTestCommand(main, [
      "--cwd",
      root,
      "--emit",
      "skeleton",
      "--scope",
      "exports",
      "--comments",
      "none",
      "--format",
      "json",
    ]);
    expect(res.exitCode).toBe(0);
    const jsonText = res.events
      .filter((e) => e.type === "output" && e.kind === "text")
      .map((e) => (e.type === "output" && e.kind === "text" ? e.text : ""))
      .join("");
    const parsed: unknown = JSON.parse(jsonText);
    expect(parsed).toMatchObject({
      schemaVersion: 1,
      scope: "exports",
      emit: "skeleton",
      packages: [
        {
          packageName: "@demo/math",
          files: [
            {
              relativePath: "packages/math/src/index.ts",
              declarations: [
                {
                  id: "packages/math/src/index.ts#L1:1",
                  name: "add",
                  kind: "function",
                  text: "export function add(a: number, b: number): number {}",
                  source: {
                    path: "packages/math/src/index.ts",
                    range: {
                      start: { line: 3, column: 1 },
                      end: { line: 5, column: 2 },
                    },
                  },
                },
              ],
              exports: [
                {
                  kind: "local",
                  exportName: "add",
                  localName: "add",
                  declarationId: "packages/math/src/index.ts#L1:1",
                },
              ],
            },
            {
              relativePath: "packages/math/src/internal.ts",
            },
          ],
        },
      ],
    });
  });

  it("rejects conflicting flags with exit code 2", async () => {
    const root = await makeFixtureRepo();
    const invalidCombos: string[][] = [
      ["--cwd", root, "--public", "--scope", "all"],
      ["--cwd", root, "--used-by", "@demo/math", "--public"],
      ["--cwd", root, "--used-by", "@demo/math", "--scope", "public"],
      ["--cwd", root, "--emit", "skeleton", "--public"],
      ["--cwd", root, "--emit", "skeleton", "--used-by", "@demo/math"],
      ["--cwd", root, "--scope", "exports"],
      ["--cwd", root, "--emit", "dts", "--scope", "exports"],
      ["--cwd", root, "--split", "--layout", "single", "-o", path.join(root, "out")],
    ];

    for (const argv of invalidCombos) {
      const result = await runTestCommand(main, argv);
      expect(result.exitCode).toBe(2);
    }
  });

  it("uses process.cwd() rather than INIT_CWD when --cwd is omitted", async () => {
    const otherRoot = await makeFixtureRepo();
    const standalone = await mkdtemp(path.join(os.tmpdir(), "sig-cli-standalone-"));
    tempDirs.push(standalone);
    await mkdir(path.join(standalone, "src"), { recursive: true });
    await writeFile(path.join(standalone, "package.json"), JSON.stringify({ name: "solo-app" }));
    await writeFile(
      path.join(standalone, "src", "index.ts"),
      `export function onlyInStandalone(): number { return 7; }\n`,
    );

    const prevCwd = process.cwd();
    const prevInitCwd = process.env.INIT_CWD;
    try {
      process.chdir(standalone);
      process.env.INIT_CWD = otherRoot;
      const result = await runTestCommand(main, ["--emit", "skeleton"]);
      expect(result.exitCode).toBe(0);
      const textOutput = result.events
        .filter((e) => e.type === "output" && e.kind === "text")
        .map((e) => (e.type === "output" && e.kind === "text" ? e.text : ""))
        .join("");
      expect(textOutput).toContain("onlyInStandalone");
      expect(textOutput).not.toContain("secretHelper");
    } finally {
      process.chdir(prevCwd);
      if (prevInitCwd === undefined) {
        delete process.env.INIT_CWD;
      } else {
        process.env.INIT_CWD = prevInitCwd;
      }
    }
  });
});
