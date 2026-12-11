import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { collectUsage } from "./usage.ts";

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

async function createUsageFixture(): Promise<string> {
  const root = await makeTempDir("sig-usage-");
  await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);

  const libDir = path.join(root, "packages", "lib");
  await mkdir(path.join(libDir, "src"), { recursive: true });
  await writeFile(
    path.join(libDir, "package.json"),
    JSON.stringify({
      name: "@ws/lib",
      exports: {
        ".": "./src/index.ts",
        "./sub": "./src/sub.ts",
        "./ns": "./src/ns.ts",
        "./reexport": "./src/reexport.ts",
      },
    }),
  );
  await writeFile(path.join(libDir, "src", "index.ts"), "export const a = 1;\n");
  await writeFile(path.join(libDir, "src", "sub.ts"), "export const s = 1;\n");
  await writeFile(path.join(libDir, "src", "ns.ts"), "export const n = 1;\n");
  await writeFile(path.join(libDir, "src", "reexport.ts"), "export const r = 1;\n");

  const app1Dir = path.join(root, "packages", "app1");
  await mkdir(path.join(app1Dir, "src"), { recursive: true });
  await writeFile(path.join(app1Dir, "package.json"), JSON.stringify({ name: "@ws/app1" }));
  await writeFile(
    path.join(app1Dir, "src", "index.ts"),
    [
      `import defExport, { a, b as renamedB } from "@ws/lib";`,
      `import type { MyType } from "@ws/lib";`,
      `export { c as exportedC } from "@ws/lib";`,
      `import "@ws/lib";`,
      `type ImportedQ = import("@ws/lib/sub").SubType;`,
      `type ImportedNested = import("@ws/lib/sub").Nested.Inner;`,
      `import * as nsMod from "@ws/lib/ns";`,
      `import { nope } from "@ws/lib/unmapped";`,
      `const dyn = (p: string) => import(p);`,
      `export { defExport, a, renamedB, nsMod, dyn, nope };`,
      `export type { MyType, ImportedQ, ImportedNested };`,
    ].join("\n"),
  );
  await writeFile(
    path.join(app1Dir, "src", "index.test.ts"),
    `import { onlyInTest } from "@ws/lib";\nexport { onlyInTest };\n`,
  );

  const app2Dir = path.join(root, "packages", "app2");
  await mkdir(path.join(app2Dir, "src"), { recursive: true });
  await writeFile(path.join(app2Dir, "package.json"), JSON.stringify({ name: "@ws/app2" }));
  await writeFile(
    path.join(app2Dir, "src", "index.ts"),
    [
      `export * from "@ws/lib/reexport";`,
      `type Whole = typeof import("@ws/lib/ns");`,
      `export type { Whole };`,
    ].join("\n"),
  );

  return root;
}

describe("collectUsage", () => {
  it("collects named, default, type-only, TSImportType, namespace, and export* usage while excluding tests", async () => {
    const root = await createUsageFixture();
    const result = await collectUsage({ cwd: root });

    const libUsage = result.byPackage["@ws/lib"];
    expect(libUsage).toBeDefined();
    expect(libUsage?.usedBy).toEqual(["@ws/app1", "@ws/app2"]);

    expect(libUsage?.subpaths["."]).toEqual({
      kind: "named",
      names: ["MyType", "a", "b", "c", "default"],
      usedBy: ["@ws/app1"],
    });
    expect(libUsage?.subpaths["./sub"]).toEqual({
      kind: "named",
      names: ["Nested", "SubType"],
      usedBy: ["@ws/app1"],
    });
    expect(libUsage?.subpaths["./ns"]).toEqual({
      kind: "all",
      usedBy: ["@ws/app1", "@ws/app2"],
    });
    expect(libUsage?.subpaths["./reexport"]).toEqual({
      kind: "all",
      usedBy: ["@ws/app2"],
    });

    expect(result.warnings).toContainEqual(
      expect.stringContaining('imports unmapped subpath "./unmapped" from @ws/lib'),
    );
    expect(result.warnings).toContainEqual(expect.stringContaining("non-literal dynamic import"));
  });

  it("filters consumers when consumers option is provided", async () => {
    const root = await createUsageFixture();
    const result = await collectUsage({ cwd: root, consumers: ["@ws/app2"] });

    const libUsage = result.byPackage["@ws/lib"];
    expect(libUsage?.usedBy).toEqual(["@ws/app2"]);
    expect(Object.keys(libUsage?.subpaths ?? {})).toEqual(["./ns", "./reexport"]);
  });
});
