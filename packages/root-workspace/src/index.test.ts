import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { findWorkspaceRoot, resolveWorkspacePackageDirs } from "./index.ts";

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

describe("findWorkspaceRoot & resolveWorkspacePackageDirs", () => {
  it("discovers pnpm workspace root from root and deeply nested member subdirectories", async () => {
    const root = await makeTempDir("rw-pnpm-");
    await writeFile(
      path.join(root, "pnpm-workspace.yaml"),
      `packages:\n  - "apps/*"\n  - "packages/*"\n  - "!packages/excluded"\n`,
    );

    const coreSrc = path.join(root, "packages", "core", "src");
    const excludedDir = path.join(root, "packages", "excluded");
    const unrelatedDir = path.join(root, "scripts", "tools");
    await mkdir(coreSrc, { recursive: true });
    await mkdir(excludedDir, { recursive: true });
    await mkdir(unrelatedDir, { recursive: true });
    await writeFile(
      path.join(root, "packages", "core", "package.json"),
      JSON.stringify({ name: "@t/core" }),
    );
    await writeFile(
      path.join(excludedDir, "package.json"),
      JSON.stringify({ name: "@t/excluded" }),
    );

    const fromRoot = await findWorkspaceRoot(root);
    expect(fromRoot?.kind).toBe("pnpm");
    expect(fromRoot?.rootDir).toBe(root);

    const fromNested = await findWorkspaceRoot({ cwd: coreSrc });
    expect(fromNested?.kind).toBe("pnpm");
    expect(fromNested?.rootDir).toBe(root);

    // Excluded and unrelated subdirectories are rejected when verifyMembership is true
    expect(await findWorkspaceRoot({ cwd: excludedDir })).toBeUndefined();
    expect(await findWorkspaceRoot({ cwd: unrelatedDir })).toBeUndefined();

    // Accepted when verifyMembership is false
    const unverified = await findWorkspaceRoot({ cwd: unrelatedDir, verifyMembership: false });
    expect(unverified?.rootDir).toBe(root);
  });

  it("detects yarn workspaces (object form + yarn.lock) and npm/bun workspaces", async () => {
    const yarnRoot = await makeTempDir("rw-yarn-");
    await writeFile(
      path.join(yarnRoot, "package.json"),
      JSON.stringify({ name: "yarn-root", workspaces: { packages: ["libs/*"] } }),
    );
    await writeFile(path.join(yarnRoot, "yarn.lock"), "");
    const libDir = path.join(yarnRoot, "libs", "a");
    await mkdir(libDir, { recursive: true });
    await writeFile(path.join(libDir, "package.json"), JSON.stringify({ name: "lib-a" }));

    const yarnWs = await findWorkspaceRoot(libDir);
    expect(yarnWs?.kind).toBe("yarn");
    expect(yarnWs?.rootDir).toBe(yarnRoot);

    const bunRoot = await makeTempDir("rw-bun-");
    await writeFile(
      path.join(bunRoot, "package.json"),
      JSON.stringify({ name: "bun-root", workspaces: ["packages/*"] }),
    );
    await writeFile(path.join(bunRoot, "bun.lock"), "");
    const bunPkg = path.join(bunRoot, "packages", "x");
    await mkdir(bunPkg, { recursive: true });
    await writeFile(path.join(bunPkg, "package.json"), JSON.stringify({ name: "pkg-x" }));

    const bunWs = await findWorkspaceRoot(bunPkg);
    expect(bunWs?.kind).toBe("bun");

    const npmRoot = await makeTempDir("rw-npm-");
    await writeFile(
      path.join(npmRoot, "package.json"),
      JSON.stringify({ name: "npm-root", workspaces: ["packages/*"] }),
    );
    const npmPkg = path.join(npmRoot, "packages", "y");
    await mkdir(npmPkg, { recursive: true });
    await writeFile(path.join(npmPkg, "package.json"), JSON.stringify({ name: "pkg-y" }));

    const npmWs = await findWorkspaceRoot(npmPkg);
    expect(npmWs?.kind).toBe("npm");
  });

  it("detects deno.jsonc and lerna.json workspaces", async () => {
    const denoRoot = await makeTempDir("rw-deno-");
    await writeFile(
      path.join(denoRoot, "deno.jsonc"),
      `{\n  // Deno workspace\n  "workspace": [\n    "crates/*",\n  ],\n}\n`,
    );
    const denoMember = path.join(denoRoot, "crates", "alpha");
    await mkdir(denoMember, { recursive: true });
    await writeFile(path.join(denoMember, "deno.json"), JSON.stringify({ name: "@d/alpha" }));

    const denoWs = await findWorkspaceRoot(denoMember);
    expect(denoWs?.kind).toBe("deno");
    expect(denoWs?.rootDir).toBe(denoRoot);
    expect(await resolveWorkspacePackageDirs(denoWs!)).toEqual([denoMember]);

    const lernaRoot = await makeTempDir("rw-lerna-");
    await writeFile(
      path.join(lernaRoot, "lerna.json"),
      JSON.stringify({ packages: ["modules/*"] }),
    );
    const lernaMember = path.join(lernaRoot, "modules", "m1");
    await mkdir(lernaMember, { recursive: true });
    await writeFile(path.join(lernaMember, "package.json"), JSON.stringify({ name: "m1" }));

    const lernaWs = await findWorkspaceRoot(lernaMember);
    expect(lernaWs?.kind).toBe("lerna");
    expect(lernaWs?.rootDir).toBe(lernaRoot);
  });

  it("excludes node_modules and deduplicates symlinked directories", async () => {
    const root = await makeTempDir("rw-dedup-");
    await writeFile(path.join(root, "pnpm-workspace.yaml"), `packages:\n  - "packages/**"\n`);

    const pkgA = path.join(root, "packages", "a");
    const pkgB = path.join(root, "packages", "b");
    const depDir = path.join(pkgB, "node_modules", "dep");
    await mkdir(path.join(pkgA, "node_modules", "@s"), { recursive: true });
    await mkdir(depDir, { recursive: true });
    await writeFile(path.join(pkgA, "package.json"), JSON.stringify({ name: "@s/a" }));
    await writeFile(path.join(pkgB, "package.json"), JSON.stringify({ name: "@s/b" }));
    await writeFile(path.join(depDir, "package.json"), JSON.stringify({ name: "dep" }));
    await symlink(pkgB, path.join(pkgA, "node_modules", "@s", "b"), "dir");

    const ws = await findWorkspaceRoot(root);
    expect(ws).toBeDefined();
    const dirs = await resolveWorkspacePackageDirs(ws!);
    expect(dirs).toEqual([pkgA, pkgB]);
  });
});
