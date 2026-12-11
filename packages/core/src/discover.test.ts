import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { discoverPackages } from "./discover.ts";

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

describe("discoverPackages", () => {
  it("discovers packages from pnpm-workspace.yaml and maps dist exports to src", async () => {
    const root = await makeTempDir("sig-discover-pnpm-");
    await writeFile(
      path.join(root, "pnpm-workspace.yaml"),
      `packages:\n  - "packages/*"\n  - "!packages/ignored"\n`,
    );

    const alphaDir = path.join(root, "packages", "alpha");
    await mkdir(path.join(alphaDir, "src"), { recursive: true });
    await writeFile(
      path.join(alphaDir, "package.json"),
      JSON.stringify({
        name: "@demo/alpha",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            import: "./dist/index.js",
          },
          "./utils": "./dist/utils.js",
          "./package.json": "./package.json",
        },
      }),
    );
    await writeFile(path.join(alphaDir, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
    await writeFile(path.join(alphaDir, "src", "index.ts"), "export const a = 1;\n");
    await writeFile(path.join(alphaDir, "src", "utils.ts"), "export const u = 2;\n");

    const ignoredDir = path.join(root, "packages", "ignored");
    await mkdir(ignoredDir, { recursive: true });
    await writeFile(
      path.join(ignoredDir, "package.json"),
      JSON.stringify({ name: "@demo/ignored" }),
    );

    const packages = await discoverPackages({ cwd: root });
    expect(packages).toHaveLength(1);
    expect(packages[0]?.name).toBe("@demo/alpha");
    expect(packages[0]?.relativeDir).toBe("packages/alpha");
    expect(packages[0]?.tsconfigPath).toBe(path.join(alphaDir, "tsconfig.json"));
    expect(packages[0]?.entryPoints.map((e) => e.relativeSourcePath)).toEqual([
      "packages/alpha/src/index.ts",
      "packages/alpha/src/utils.ts",
    ]);
  });

  it("discovers packages from root package.json workspaces object", async () => {
    const root = await makeTempDir("sig-discover-ws-");
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "root",
        workspaces: { packages: ["libs/*"] },
      }),
    );

    const libDir = path.join(root, "libs", "one");
    await mkdir(path.join(libDir, "src"), { recursive: true });
    await writeFile(
      path.join(libDir, "package.json"),
      JSON.stringify({ name: "lib-one", main: "./dist/index.js" }),
    );
    await writeFile(path.join(libDir, "src", "index.ts"), "export const one = 1;\n");

    const packages = await discoverPackages({ cwd: root });
    expect(packages).toHaveLength(1);
    expect(packages[0]?.name).toBe("lib-one");
    expect(packages[0]?.entryPoints[0]?.relativeSourcePath).toBe("libs/one/src/index.ts");
  });

  it("treats a non-monorepo directory as a single package", async () => {
    const root = await makeTempDir("sig-discover-single-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "solo-pkg" }));
    await writeFile(path.join(root, "src", "index.ts"), "export const solo = true;\n");

    const packages = await discoverPackages({ cwd: root });
    expect(packages).toHaveLength(1);
    expect(packages[0]?.name).toBe("solo-pkg");
    expect(packages[0]?.relativeDir).toBe(".");
    expect(packages[0]?.entryPoints[0]?.relativeSourcePath).toBe("src/index.ts");
  });

  it("filters targets by name or path and throws on unknown target", async () => {
    const root = await makeTempDir("sig-discover-filter-");
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
    );

    for (const name of ["a", "b"]) {
      const dir = path.join(root, "packages", name);
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: `@scope/${name}` }));
      await writeFile(path.join(dir, "src", "index.ts"), `export const ${name} = 1;\n`);
    }

    const byName = await discoverPackages({ cwd: root, targets: ["@scope/a"] });
    expect(byName.map((p) => p.name)).toEqual(["@scope/a"]);

    const byRel = await discoverPackages({ cwd: root, targets: ["./packages/b"] });
    expect(byRel.map((p) => p.name)).toEqual(["@scope/b"]);

    const byAbs = await discoverPackages({
      cwd: root,
      targets: [path.join(root, "packages", "a")],
    });
    expect(byAbs.map((p) => p.name)).toEqual(["@scope/a"]);

    await expect(discoverPackages({ cwd: root, targets: ["does-not-exist"] })).rejects.toThrow(
      /Target package\(s\) not found: does-not-exist/,
    );
  });

  it("ignores node_modules and deduplicates symlinks with recursive globs", async () => {
    const root = await makeTempDir("sig-discover-recursive-");
    await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/**"\n`);

    const pkgADir = path.join(root, "packages", "a");
    const pkgBDir = path.join(root, "packages", "b");
    const depDir = path.join(pkgBDir, "node_modules", "dep");
    await mkdir(path.join(pkgADir, "node_modules", "@demo"), { recursive: true });
    await mkdir(depDir, { recursive: true });

    await writeFile(path.join(pkgADir, "package.json"), JSON.stringify({ name: "@demo/a" }));
    await writeFile(path.join(pkgBDir, "package.json"), JSON.stringify({ name: "@demo/b" }));
    await writeFile(path.join(depDir, "package.json"), JSON.stringify({ name: "dep" }));
    await symlink(pkgBDir, path.join(pkgADir, "node_modules", "@demo", "b"), "dir");

    const packages = await discoverPackages({ cwd: root });
    expect(packages.map((p) => p.name)).toEqual(["@demo/a", "@demo/b"]);
  });

  it("supports array fallback targets in exports", async () => {
    const root = await makeTempDir("sig-discover-array-exports-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "array-exports",
        exports: {
          ".": ["./dist/index.js", "./fallback.js"],
        },
      }),
    );
    await writeFile(path.join(root, "src", "index.ts"), "export const ok = true;\n");

    const packages = await discoverPackages({ cwd: root });
    expect(packages[0]?.entryPoints.map((e) => e.relativeSourcePath)).toEqual(["src/index.ts"]);
  });
});
