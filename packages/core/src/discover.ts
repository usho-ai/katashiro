import { access, glob, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import type { DiscoveredEntryPoint, DiscoveredPackage, DiscoverOptions } from "./types.ts";

const pnpmWorkspaceSchema = z.object({
  packages: z.array(z.string()).optional(),
});

const packageJsonSchema = z.object({
  name: z.string().optional(),
  main: z.string().optional(),
  types: z.string().optional(),
  typings: z.string().optional(),
  exports: z.unknown().optional(),
  workspaces: z
    .union([
      z.array(z.string()),
      z.object({
        packages: z.array(z.string()).optional(),
      }),
    ])
    .optional(),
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

function hasNodeModulesSegment(filePath: string): boolean {
  return filePath.split(path.sep).includes("node_modules");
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

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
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

async function readWorkspacePatterns(cwd: string): Promise<readonly string[] | null> {
  const pnpmWorkspacePath = path.join(cwd, "pnpm-workspace.yaml");
  if (await isFile(pnpmWorkspacePath)) {
    const raw = await readFile(pnpmWorkspacePath, "utf8");
    const parsed: unknown = parseYaml(raw);
    const result = pnpmWorkspaceSchema.safeParse(parsed);
    if (result.success && result.data.packages && result.data.packages.length > 0) {
      return result.data.packages;
    }
  }

  const rootPkg = await readPackageJson(cwd);
  if (rootPkg?.workspaces) {
    if (Array.isArray(rootPkg.workspaces)) {
      return rootPkg.workspaces.length > 0 ? rootPkg.workspaces : null;
    }
    if (rootPkg.workspaces.packages && rootPkg.workspaces.packages.length > 0) {
      return rootPkg.workspaces.packages;
    }
  }

  return null;
}

async function expandWorkspacePatterns(
  cwd: string,
  patterns: readonly string[],
): Promise<readonly string[]> {
  const positive: string[] = [];
  const negative: string[] = [];

  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) {
      continue;
    }
    if (pattern.startsWith("!")) {
      negative.push(pattern.slice(1));
    } else {
      positive.push(pattern);
    }
  }

  const excludedRealDirs = new Set<string>();
  for (const pattern of negative) {
    for await (const match of glob(pattern, { cwd })) {
      const absDir = path.resolve(cwd, match);
      excludedRealDirs.add(absDir);
      try {
        excludedRealDirs.add(await realpath(absDir));
      } catch {
        // Ignore non-existent paths during exclusion resolution.
      }
    }
  }

  const matchedDirs = new Map<string, string>();
  for (const pattern of positive) {
    for await (const match of glob(pattern, { cwd })) {
      const absDir = path.resolve(cwd, match);
      if (hasNodeModulesSegment(absDir)) {
        continue;
      }
      if (!(await isDirectory(absDir))) {
        continue;
      }
      let realDir = absDir;
      try {
        realDir = await realpath(absDir);
      } catch {
        // Keep unresolved path if realpath fails.
      }
      if (excludedRealDirs.has(absDir) || excludedRealDirs.has(realDir)) {
        continue;
      }
      if (matchedDirs.has(realDir)) {
        continue;
      }
      const hasPkg = await isFile(path.join(absDir, "package.json"));
      const hasTsconfig = await isFile(path.join(absDir, "tsconfig.json"));
      if (hasPkg || hasTsconfig) {
        matchedDirs.set(realDir, absDir);
      }
    }
  }

  return [...matchedDirs.values()].sort(compareCodeUnits);
}

function isTypeScriptSourcePath(filePath: string): boolean {
  if (filePath.endsWith(".d.ts") || filePath.endsWith(".d.mts") || filePath.endsWith(".d.cts")) {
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
  cwd: string,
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
      relativeSourcePath: toPosixPath(path.relative(cwd, sourcePath)),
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

async function inspectPackage(cwd: string, pkgDir: string): Promise<DiscoveredPackage> {
  const pkgJson = await readPackageJson(pkgDir);
  const rawRelative = toPosixPath(path.relative(cwd, pkgDir));
  const relativeDir = rawRelative === "" ? "." : rawRelative;
  const name = pkgJson?.name ?? (relativeDir === "." ? path.basename(pkgDir) : relativeDir);
  const tsconfigCandidate = path.join(pkgDir, "tsconfig.json");
  const tsconfigPath = (await pathExists(tsconfigCandidate)) ? tsconfigCandidate : null;
  const entryPoints = await resolveEntryPoints(cwd, pkgDir, pkgJson);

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

function matchesTarget(cwd: string, pkg: DiscoveredPackage, target: string): boolean {
  if (pkg.name === target) {
    return true;
  }
  const normalizedTarget = normalizeTargetPath(target);
  if (pkg.relativeDir === normalizedTarget) {
    return true;
  }
  const resolvedTarget = path.resolve(cwd, target);
  return resolvedTarget === pkg.dir;
}

export async function discoverPackages(options: DiscoverOptions): Promise<DiscoveredPackage[]> {
  const cwd = path.resolve(options.cwd);
  const patterns = await readWorkspacePatterns(cwd);

  const packageDirs = patterns !== null ? await expandWorkspacePatterns(cwd, patterns) : [cwd];

  const discovered = await Promise.all(packageDirs.map((dir) => inspectPackage(cwd, dir)));
  discovered.sort((a, b) => compareCodeUnits(a.relativeDir, b.relativeDir));

  const targets = options.targets?.filter((t) => t.trim().length > 0) ?? [];
  if (targets.length === 0) {
    return discovered;
  }

  const selected: DiscoveredPackage[] = [];
  const selectedDirs = new Set<string>();
  const missing: string[] = [];

  for (const target of targets) {
    const match = discovered.find((pkg) => matchesTarget(cwd, pkg, target));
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
