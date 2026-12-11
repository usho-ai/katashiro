import { glob, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

export type WorkspaceKind = "pnpm" | "yarn" | "npm" | "bun" | "deno" | "lerna";

export interface WorkspaceRoot {
  readonly kind: WorkspaceKind;
  readonly rootDir: string;
  readonly patterns: readonly string[];
  readonly configPath: string;
}

export interface FindWorkspaceRootOptions {
  readonly cwd?: string;
  readonly verifyMembership?: boolean;
}

const pnpmWorkspaceSchema = z.object({
  packages: z.array(z.string()).optional(),
});

const packageJsonWorkspaceSchema = z.object({
  packageManager: z.string().optional(),
  workspaces: z
    .union([
      z.array(z.string()),
      z.object({
        packages: z.array(z.string()).optional(),
      }),
    ])
    .optional(),
});

const denoWorkspaceSchema = z.object({
  workspace: z.array(z.string()).optional(),
});

const lernaConfigSchema = z.object({
  packages: z.array(z.string()).optional(),
});

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasNodeModulesSegment(filePath: string): boolean {
  return filePath.split(path.sep).includes("node_modules");
}

function isPathInside(filePath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, filePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function safeRealpath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return path.resolve(filePath);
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

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

function stripJsoncComments(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseJsonSafe(raw: string, filePath: string, allowJsonc = false): unknown {
  const text = allowJsonc ? stripJsoncComments(raw) : raw;
  try {
    return JSON.parse(text);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse ${filePath}: ${detail}`);
  }
}

async function detectPackageJsonWorkspaceKind(
  dir: string,
  packageManager?: string,
): Promise<WorkspaceKind> {
  if (packageManager) {
    const normalized = packageManager.trim().toLowerCase();
    if (normalized.startsWith("yarn@")) {
      return "yarn";
    }
    if (normalized.startsWith("bun@")) {
      return "bun";
    }
    if (normalized.startsWith("pnpm@")) {
      return "pnpm";
    }
    if (normalized.startsWith("npm@")) {
      return "npm";
    }
  }

  if (await isFile(path.join(dir, "yarn.lock"))) {
    return "yarn";
  }
  if ((await isFile(path.join(dir, "bun.lock"))) || (await isFile(path.join(dir, "bun.lockb")))) {
    return "bun";
  }
  if (await isFile(path.join(dir, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  return "npm";
}

function nonEmptyTrimmedPatterns(
  patterns: readonly string[] | undefined,
): readonly string[] | null {
  if (!patterns) {
    return null;
  }
  const filtered = patterns.map((p) => p.trim()).filter((p) => p.length > 0);
  return filtered.length > 0 ? filtered : null;
}

async function readWorkspaceAtDir(dir: string): Promise<WorkspaceRoot | undefined> {
  // 1. pnpm-workspace.yaml / pnpm-workspace.yml
  for (const filename of ["pnpm-workspace.yaml", "pnpm-workspace.yml"]) {
    const configPath = path.join(dir, filename);
    if (await isFile(configPath)) {
      const raw = await readFile(configPath, "utf8");
      const parsed: unknown = parseYaml(raw);
      const result = pnpmWorkspaceSchema.safeParse(parsed);
      const patterns = result.success ? nonEmptyTrimmedPatterns(result.data.packages) : null;
      if (patterns !== null) {
        return { kind: "pnpm", rootDir: dir, patterns, configPath };
      }
    }
  }

  // 2. package.json workspaces
  const pkgJsonPath = path.join(dir, "package.json");
  if (await isFile(pkgJsonPath)) {
    const raw = await readFile(pkgJsonPath, "utf8");
    const parsed = parseJsonSafe(raw, pkgJsonPath);
    const result = packageJsonWorkspaceSchema.safeParse(parsed);
    if (result.success && result.data.workspaces !== undefined) {
      const rawPatterns = Array.isArray(result.data.workspaces)
        ? result.data.workspaces
        : result.data.workspaces.packages;
      const patterns = nonEmptyTrimmedPatterns(rawPatterns);
      if (patterns !== null) {
        const kind = await detectPackageJsonWorkspaceKind(dir, result.data.packageManager);
        return { kind, rootDir: dir, patterns, configPath: pkgJsonPath };
      }
    }
  }

  // 3. deno.json / deno.jsonc
  for (const filename of ["deno.json", "deno.jsonc"]) {
    const configPath = path.join(dir, filename);
    if (await isFile(configPath)) {
      const raw = await readFile(configPath, "utf8");
      const parsed = parseJsonSafe(raw, configPath, filename.endsWith(".jsonc"));
      const result = denoWorkspaceSchema.safeParse(parsed);
      const patterns = result.success ? nonEmptyTrimmedPatterns(result.data.workspace) : null;
      if (patterns !== null) {
        return { kind: "deno", rootDir: dir, patterns, configPath };
      }
    }
  }

  // 4. lerna.json
  const lernaPath = path.join(dir, "lerna.json");
  if (await isFile(lernaPath)) {
    const raw = await readFile(lernaPath, "utf8");
    const parsed = parseJsonSafe(raw, lernaPath);
    const result = lernaConfigSchema.safeParse(parsed);
    const patterns = result.success ? nonEmptyTrimmedPatterns(result.data.packages) : null;
    if (patterns !== null) {
      return { kind: "lerna", rootDir: dir, patterns, configPath: lernaPath };
    }
  }

  return undefined;
}

async function hasPackageManifest(dir: string, kind: WorkspaceKind): Promise<boolean> {
  if (await isFile(path.join(dir, "package.json"))) {
    return true;
  }
  if (kind === "deno") {
    return (
      (await isFile(path.join(dir, "deno.json"))) || (await isFile(path.join(dir, "deno.jsonc")))
    );
  }
  return false;
}

export async function resolveWorkspacePackageDirs(
  workspace: WorkspaceRoot,
): Promise<readonly string[]> {
  const positive: string[] = [];
  const negative: string[] = [];

  for (const rawPattern of workspace.patterns) {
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

  const excludedDirs = new Set<string>();
  for (const pattern of negative) {
    for await (const match of glob(pattern, { cwd: workspace.rootDir })) {
      const absDir = path.resolve(workspace.rootDir, match);
      excludedDirs.add(absDir);
      excludedDirs.add(await safeRealpath(absDir));
    }
  }

  const matchedDirs = new Map<string, string>();
  for (const pattern of positive) {
    for await (const match of glob(pattern, { cwd: workspace.rootDir })) {
      const absDir = path.resolve(workspace.rootDir, match);
      if (hasNodeModulesSegment(absDir)) {
        continue;
      }
      if (!(await isDirectory(absDir))) {
        continue;
      }
      const realDir = await safeRealpath(absDir);
      if (excludedDirs.has(absDir) || excludedDirs.has(realDir)) {
        continue;
      }
      if (matchedDirs.has(realDir)) {
        continue;
      }
      if (await hasPackageManifest(absDir, workspace.kind)) {
        matchedDirs.set(realDir, absDir);
      }
    }
  }

  return [...matchedDirs.values()].sort(compareCodeUnits);
}

export async function findWorkspaceRoot(
  options?: string | FindWorkspaceRootOptions,
): Promise<WorkspaceRoot | undefined> {
  const normalized: FindWorkspaceRootOptions =
    typeof options === "string" ? { cwd: options } : (options ?? {});
  const verifyMembership = normalized.verifyMembership ?? true;
  const startDir = path.resolve(normalized.cwd ?? process.cwd());
  const realStartDir = await safeRealpath(startDir);

  let current = startDir;
  while (true) {
    const candidate = await readWorkspaceAtDir(current);
    if (candidate !== undefined) {
      if (!verifyMembership) {
        return candidate;
      }

      const realRoot = await safeRealpath(candidate.rootDir);
      if (realStartDir === realRoot) {
        return candidate;
      }

      const memberDirs = await resolveWorkspacePackageDirs(candidate);
      for (const memberDir of memberDirs) {
        const realMember = await safeRealpath(memberDir);
        if (isPathInside(realStartDir, realMember)) {
          return candidate;
        }
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return undefined;
}
