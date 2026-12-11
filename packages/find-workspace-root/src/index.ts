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

export interface ResolveWorkspacePackageDirsOptions {
  readonly includeTsconfigOnly?: boolean;
}

export interface FindWorkspaceRootOptions extends ResolveWorkspacePackageDirsOptions {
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

const GLOB_EXCLUDE_NODE_MODULES = ["**/node_modules/**", "node_modules"];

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

function stripJsoncCommentsAndTrailingCommas(source: string): string {
  const withoutComments: string[] = [];
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inString) {
      withoutComments.push(ch);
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
      withoutComments.push(ch);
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

    withoutComments.push(ch);
    i += 1;
  }

  // Second string-aware pass to remove trailing commas before `}` or `]`
  const clean = withoutComments.join("");
  const out: string[] = [];
  inString = false;
  escaped = false;

  for (let idx = 0; idx < clean.length; idx += 1) {
    const ch = clean[idx]!;
    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      continue;
    }

    if (ch === ",") {
      let lookahead = idx + 1;
      while (lookahead < clean.length && /\s/.test(clean[lookahead]!)) {
        lookahead += 1;
      }
      const nextSig = clean[lookahead];
      if (nextSig === "}" || nextSig === "]") {
        continue;
      }
    }

    out.push(ch);
  }

  return out.join("");
}

function tryParseJson(raw: string, allowJsonc = false): unknown {
  const text = allowJsonc ? stripJsoncCommentsAndTrailingCommas(raw) : raw;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function tryReadFile(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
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
      const raw = await tryReadFile(configPath);
      if (raw !== undefined) {
        try {
          const parsed: unknown = parseYaml(raw);
          const result = pnpmWorkspaceSchema.safeParse(parsed);
          const patterns = result.success ? nonEmptyTrimmedPatterns(result.data.packages) : null;
          if (patterns !== null) {
            return { kind: "pnpm", rootDir: dir, patterns, configPath };
          }
        } catch {
          // Ignore malformed YAML when probing workspace configs.
        }
      }
    }
  }

  // 2. package.json workspaces
  const pkgJsonPath = path.join(dir, "package.json");
  if (await isFile(pkgJsonPath)) {
    const raw = await tryReadFile(pkgJsonPath);
    if (raw !== undefined) {
      const parsed = tryParseJson(raw);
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
  }

  // 3. deno.json / deno.jsonc
  for (const filename of ["deno.json", "deno.jsonc"]) {
    const configPath = path.join(dir, filename);
    if (await isFile(configPath)) {
      const raw = await tryReadFile(configPath);
      if (raw !== undefined) {
        const parsed = tryParseJson(raw, filename.endsWith(".jsonc"));
        const result = denoWorkspaceSchema.safeParse(parsed);
        const patterns = result.success ? nonEmptyTrimmedPatterns(result.data.workspace) : null;
        if (patterns !== null) {
          return { kind: "deno", rootDir: dir, patterns, configPath };
        }
      }
    }
  }

  // 4. lerna.json (defaults to ["packages/*"] when packages is omitted)
  const lernaPath = path.join(dir, "lerna.json");
  if (await isFile(lernaPath)) {
    const raw = await tryReadFile(lernaPath);
    if (raw !== undefined) {
      const parsed = tryParseJson(raw);
      const result = lernaConfigSchema.safeParse(parsed);
      if (result.success) {
        const patterns =
          result.data.packages === undefined
            ? ["packages/*"]
            : nonEmptyTrimmedPatterns(result.data.packages);
        if (patterns !== null) {
          return { kind: "lerna", rootDir: dir, patterns, configPath: lernaPath };
        }
      }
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

async function hasAncestorPackageInsideRoot(
  realDir: string,
  realRootDir: string,
  kind: WorkspaceKind,
  manifestDirs: ReadonlyMap<string, string>,
  tsconfigOnlyDirs: ReadonlyMap<string, string>,
): Promise<boolean> {
  let current = path.dirname(realDir);
  while (current !== realRootDir && isPathInside(current, realRootDir)) {
    if (manifestDirs.has(current) || tsconfigOnlyDirs.has(current)) {
      return true;
    }
    if (await hasPackageManifest(current, kind)) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return false;
}

export async function resolveWorkspacePackageDirs(
  workspace: WorkspaceRoot,
  options?: ResolveWorkspacePackageDirsOptions,
): Promise<readonly string[]> {
  const includeTsconfigOnly = options?.includeTsconfigOnly ?? false;
  const realRootDir = await safeRealpath(workspace.rootDir);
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

  const excludedRealDirs: string[] = [];
  const excludedSet = new Set<string>();
  for (const pattern of negative) {
    for await (const match of glob(pattern, {
      cwd: workspace.rootDir,
      exclude: GLOB_EXCLUDE_NODE_MODULES,
    })) {
      const absDir = path.resolve(workspace.rootDir, match);
      const realDir = await safeRealpath(absDir);
      if (!excludedSet.has(realDir)) {
        excludedSet.add(realDir);
        excludedRealDirs.push(realDir);
      }
    }
  }

  const manifestDirs = new Map<string, string>();
  const tsconfigOnlyDirs = new Map<string, string>();

  for (const pattern of positive) {
    for await (const match of glob(pattern, {
      cwd: workspace.rootDir,
      exclude: GLOB_EXCLUDE_NODE_MODULES,
    })) {
      const absDir = path.resolve(workspace.rootDir, match);
      if (hasNodeModulesSegment(absDir)) {
        continue;
      }
      if (!(await isDirectory(absDir))) {
        continue;
      }
      const realDir = await safeRealpath(absDir);
      if (
        excludedSet.has(realDir) ||
        excludedRealDirs.some((excludedDir) => isPathInside(realDir, excludedDir))
      ) {
        continue;
      }
      if (manifestDirs.has(realDir) || tsconfigOnlyDirs.has(realDir)) {
        continue;
      }
      if (await hasPackageManifest(absDir, workspace.kind)) {
        manifestDirs.set(realDir, absDir);
      } else if (includeTsconfigOnly && (await isFile(path.join(absDir, "tsconfig.json")))) {
        tsconfigOnlyDirs.set(realDir, absDir);
      }
    }
  }

  const resolved: string[] = [...manifestDirs.values()];

  for (const [realDir, absDir] of tsconfigOnlyDirs) {
    const nestedUnderPackage = await hasAncestorPackageInsideRoot(
      realDir,
      realRootDir,
      workspace.kind,
      manifestDirs,
      tsconfigOnlyDirs,
    );
    if (!nestedUnderPackage) {
      resolved.push(absDir);
    }
  }

  return resolved.sort(compareCodeUnits);
}

export async function findWorkspaceRoot(
  options?: string | FindWorkspaceRootOptions,
): Promise<WorkspaceRoot | undefined> {
  const normalized: FindWorkspaceRootOptions =
    typeof options === "string" ? { cwd: options } : (options ?? {});
  const verifyMembership = normalized.verifyMembership ?? true;
  const includeTsconfigOnly = normalized.includeTsconfigOnly ?? false;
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

      const memberDirs = await resolveWorkspacePackageDirs(candidate, { includeTsconfigOnly });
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
