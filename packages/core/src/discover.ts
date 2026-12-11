import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { findWorkspaceRoot, resolveWorkspacePackageDirs } from "@katashiro/find-workspace-root";
import { z } from "zod";

import type { DiscoveredEntryPoint, DiscoveredPackage, DiscoverOptions } from "./types.ts";

const packageJsonSchema = z.object({
  name: z.string().optional(),
  main: z.string().optional(),
  types: z.string().optional(),
  typings: z.string().optional(),
  exports: z.unknown().optional(),
});

type ParsedPackageJson = z.infer<typeof packageJsonSchema>;

const TS_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"] as const;
const BUILT_EXTENSIONS = [".d.ts", ".d.mts", ".d.cts", ".js", ".mjs", ".cjs"] as const;
const BUILD_DIR_PREFIXES = ["dist/", "build/", "lib/", "out/"] as const;
const CONDITION_PRIORITY = ["types", "import", "node", "default", "require"] as const;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function isDeclarationPath(filePath: string): boolean {
  return filePath.endsWith(".d.ts") || filePath.endsWith(".d.mts") || filePath.endsWith(".d.cts");
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function readPackageJson(dir: string): Promise<ParsedPackageJson | null> {
  const pkgPath = path.join(dir, "package.json");
  if (!(await isFile(pkgPath))) {
    return null;
  }
  const raw = await readFile(pkgPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse ${pkgPath}: ${detail}`);
  }
  const result = packageJsonSchema.safeParse(parsed);
  if (!result.success) {
    return null;
  }
  return result.data;
}

function isTypeScriptSourcePath(filePath: string): boolean {
  if (isDeclarationPath(filePath)) {
    return false;
  }
  return TS_SOURCE_EXTENSIONS.some((ext) => filePath.endsWith(ext));
}

function stripBuiltExtension(relPath: string): string | null {
  for (const ext of BUILT_EXTENSIONS) {
    if (relPath.endsWith(ext)) {
      return relPath.slice(0, -ext.length);
    }
  }
  return null;
}

async function resolveTargetToSourceFile(pkgDir: string, target: string): Promise<string | null> {
  if (target.includes("*")) {
    return null;
  }
  const normalized = target.replace(/^\.\//, "");
  if (normalized.endsWith(".json") || normalized.endsWith(".css")) {
    return null;
  }

  const directAbs = path.resolve(pkgDir, normalized);
  if (isTypeScriptSourcePath(directAbs) && (await isFile(directAbs))) {
    return directAbs;
  }

  const stem = stripBuiltExtension(normalized);
  if (stem !== null) {
    const candidateStems: string[] = [];
    for (const prefix of BUILD_DIR_PREFIXES) {
      if (stem.startsWith(prefix)) {
        const rest = stem.slice(prefix.length);
        candidateStems.push(`src/${rest}`);
        candidateStems.push(rest);
      }
    }
    candidateStems.push(stem);
    if (!stem.startsWith("src/")) {
      candidateStems.push(`src/${stem}`);
    }

    for (const candidateStem of candidateStems) {
      for (const ext of TS_SOURCE_EXTENSIONS) {
        const candidateAbs = path.resolve(pkgDir, `${candidateStem}${ext}`);
        if (await isFile(candidateAbs)) {
          return candidateAbs;
        }
      }
    }
  }

  if (isDeclarationPath(directAbs) && (await isFile(directAbs))) {
    return directAbs;
  }

  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickConditionTarget(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const resolved = pickConditionTarget(item);
      if (resolved !== null) {
        return resolved;
      }
    }
    return null;
  }
  if (!isPlainRecord(value)) {
    return null;
  }
  for (const key of CONDITION_PRIORITY) {
    if (key in value) {
      const resolved = pickConditionTarget(value[key]);
      if (resolved !== null) {
        return resolved;
      }
    }
  }
  for (const entryValue of Object.values(value)) {
    const resolved = pickConditionTarget(entryValue);
    if (resolved !== null) {
      return resolved;
    }
  }
  return null;
}

function extractExportTargets(
  exportsField: unknown,
): readonly { exportPath: string; target: string }[] {
  if (typeof exportsField === "string") {
    return [{ exportPath: ".", target: exportsField }];
  }
  if (!isPlainRecord(exportsField)) {
    return [];
  }

  const keys = Object.keys(exportsField);
  const isSubpathMap = keys.some((key) => key.startsWith("."));

  if (!isSubpathMap) {
    const target = pickConditionTarget(exportsField);
    return target !== null ? [{ exportPath: ".", target }] : [];
  }

  const results: { exportPath: string; target: string }[] = [];
  for (const [subpath, value] of Object.entries(exportsField)) {
    if (subpath === "./package.json" || subpath.includes("*")) {
      continue;
    }
    const target = pickConditionTarget(value);
    if (target !== null) {
      results.push({ exportPath: subpath, target });
    }
  }
  return results;
}

async function resolveEntryPoints(
  baseDir: string,
  pkgDir: string,
  pkgJson: ParsedPackageJson | null,
): Promise<readonly DiscoveredEntryPoint[]> {
  const entries: DiscoveredEntryPoint[] = [];
  const seenSources = new Set<string>();

  const addEntry = (exportPath: string, sourcePath: string): void => {
    if (seenSources.has(sourcePath)) {
      return;
    }
    seenSources.add(sourcePath);
    entries.push({
      exportPath,
      sourcePath,
      relativeSourcePath: toPosixPath(path.relative(baseDir, sourcePath)),
    });
  };

  if (pkgJson?.exports !== undefined) {
    for (const { exportPath, target } of extractExportTargets(pkgJson.exports)) {
      const resolved = await resolveTargetToSourceFile(pkgDir, target);
      if (resolved !== null) {
        addEntry(exportPath, resolved);
      }
    }
  }

  if (entries.length === 0 && pkgJson) {
    const fallbackTargets = [pkgJson.types, pkgJson.typings, pkgJson.main];
    for (const target of fallbackTargets) {
      if (!target) {
        continue;
      }
      const resolved = await resolveTargetToSourceFile(pkgDir, target);
      if (resolved !== null) {
        addEntry(".", resolved);
        break;
      }
    }
  }

  if (entries.length === 0) {
    const defaultCandidates = ["src/index.ts", "src/index.tsx", "src/index.mts", "index.ts"];
    for (const candidate of defaultCandidates) {
      const absCandidate = path.join(pkgDir, candidate);
      if (await isFile(absCandidate)) {
        addEntry(".", absCandidate);
        break;
      }
    }
  }

  return entries;
}

async function inspectPackage(baseDir: string, pkgDir: string): Promise<DiscoveredPackage> {
  const pkgJson = await readPackageJson(pkgDir);
  const rawRelative = toPosixPath(path.relative(baseDir, pkgDir));
  const relativeDir = rawRelative === "" ? "." : rawRelative;
  const name = pkgJson?.name ?? (relativeDir === "." ? path.basename(pkgDir) : relativeDir);
  const tsconfigCandidate = path.join(pkgDir, "tsconfig.json");
  const tsconfigPath = (await pathExists(tsconfigCandidate)) ? tsconfigCandidate : null;
  const entryPoints = await resolveEntryPoints(baseDir, pkgDir, pkgJson);

  return {
    name,
    dir: pkgDir,
    relativeDir,
    tsconfigPath,
    entryPoints,
  };
}

function normalizeTargetPath(target: string): string {
  const posix = toPosixPath(target).replace(/\/+$/, "");
  if (posix === "." || posix === "./") {
    return ".";
  }
  return posix.replace(/^\.\//, "");
}

function findMatchingPackage(
  cwd: string,
  baseDir: string,
  discovered: readonly DiscoveredPackage[],
  target: string,
): DiscoveredPackage | undefined {
  const byName = discovered.find((pkg) => pkg.name === target);
  if (byName !== undefined) {
    return byName;
  }

  const cwdResolved = path.resolve(cwd, target);
  const byCwdPath = discovered.find((pkg) => pkg.dir === cwdResolved);
  if (byCwdPath !== undefined) {
    return byCwdPath;
  }

  const normalizedTarget = normalizeTargetPath(target);
  const baseResolved = path.resolve(baseDir, target);
  return discovered.find((pkg) => pkg.relativeDir === normalizedTarget || pkg.dir === baseResolved);
}

export async function discoverPackages(options: DiscoverOptions): Promise<DiscoveredPackage[]> {
  const cwd = path.resolve(options.cwd);
  const workspace = await findWorkspaceRoot({ cwd, includeTsconfigOnly: true });
  const baseDir = workspace !== undefined ? workspace.rootDir : cwd;
  const packageDirs =
    workspace !== undefined
      ? await resolveWorkspacePackageDirs(workspace, { includeTsconfigOnly: true })
      : [cwd];

  const discovered = await Promise.all(packageDirs.map((dir) => inspectPackage(baseDir, dir)));
  discovered.sort((a, b) => compareCodeUnits(a.relativeDir, b.relativeDir));

  const targets = options.targets?.filter((t) => t.trim().length > 0) ?? [];
  if (targets.length === 0) {
    return discovered;
  }

  const selected: DiscoveredPackage[] = [];
  const selectedDirs = new Set<string>();
  const missing: string[] = [];

  for (const target of targets) {
    const match = findMatchingPackage(cwd, baseDir, discovered, target);
    if (!match) {
      missing.push(target);
      continue;
    }
    if (!selectedDirs.has(match.dir)) {
      selectedDirs.add(match.dir);
      selected.push(match);
    }
  }

  if (missing.length > 0) {
    const available = discovered.map((pkg) => `${pkg.name} (${pkg.relativeDir})`).join(", ");
    throw new Error(
      `Target package(s) not found: ${missing.join(", ")}. Available packages: ${available || "(none)"}`,
    );
  }

  return selected;
}
