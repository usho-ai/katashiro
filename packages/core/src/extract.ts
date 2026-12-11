import { execFile } from "node:child_process";
import {
  access,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";

import { discoverPackages } from "./discover.ts";
import { transformDeclaration } from "./transform.ts";
import type {
  DiscoveredPackage,
  ExtractedFile,
  ExtractionResult,
  ExtractOptions,
  PackageExtractionResult,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const TEST_DTS_RE = /\.(?:test|spec)\.d\.[cm]?ts$/i;
const DTS_EXT_RE = /\.d\.[cm]?ts$/i;
const TS_SOURCE_RE = /\.(?:[cm]?ts|tsx)$/i;
const TEST_SOURCE_RE = /\.(?:test|spec)\.(?:[cm]?ts|tsx)$/i;
const IGNORED_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git"]);

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function isPathInside(filePath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, filePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function hasNodeModulesSegment(filePath: string): boolean {
  return filePath.split(path.sep).includes("node_modules");
}

function commonAncestorDir(dirs: readonly string[]): string {
  const [first, ...rest] = dirs;
  if (first === undefined) {
    return path.sep;
  }
  let current = path.resolve(first);
  for (const rawDir of rest) {
    const target = path.resolve(rawDir);
    while (!isPathInside(target, current)) {
      const parent = path.dirname(current);
      if (parent === current) {
        return current;
      }
      current = parent;
    }
  }
  return current;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function findCompilerWalkingUp(startDir: string): Promise<string | null> {
  const binNames =
    process.platform === "win32" ? ["tsgo.cmd", "tsc.cmd", "tsgo", "tsc"] : ["tsgo", "tsc"];
  let current = path.resolve(startDir);
  while (true) {
    for (const binName of binNames) {
      const candidate = path.join(current, "node_modules", ".bin", binName);
      if (await isRegularFile(candidate)) {
        return candidate;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

async function resolveCompiler(cwd: string, explicitCompiler?: string): Promise<string> {
  if (explicitCompiler) {
    return explicitCompiler;
  }

  const fromCwd = await findCompilerWalkingUp(cwd);
  if (fromCwd !== null) {
    return fromCwd;
  }

  const fromSelf = await findCompilerWalkingUp(import.meta.dirname);
  if (fromSelf !== null) {
    return fromSelf;
  }

  return "tsc";
}

interface TscRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function isExecError(error: unknown): error is {
  code?: number | string;
  stdout?: string;
  stderr?: string;
  message?: string;
} {
  return typeof error === "object" && error !== null;
}

async function runCompiler(
  compiler: string,
  args: readonly string[],
  cwd: string,
): Promise<TscRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(compiler, [...args], {
      cwd,
      maxBuffer: 50 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error: unknown) {
    if (isExecError(error)) {
      if (error.code === "ENOENT") {
        throw new Error(`TypeScript compiler not found: ${compiler}`);
      }
      return {
        exitCode: typeof error.code === "number" ? error.code : 1,
        stdout: typeof error.stdout === "string" ? error.stdout : "",
        stderr: typeof error.stderr === "string" ? error.stderr : "",
      };
    }
    throw error;
  }
}

function appendCompilerWarning(
  warnings: string[],
  packageName: string,
  runResult: TscRunResult,
  emittedCount: number,
): void {
  if (runResult.exitCode === 0) {
    return;
  }
  if (emittedCount > 0) {
    warnings.push(
      `${packageName}: compiler exited with code ${runResult.exitCode}; extracted declarations with diagnostics`,
    );
    return;
  }
  const detail = (runResult.stderr || runResult.stdout).trim().split("\n").slice(0, 3).join(" ");
  warnings.push(
    `${packageName}: compiler exited with code ${runResult.exitCode} and emitted no declarations${detail ? ` (${detail})` : ""}`,
  );
}

async function collectFilesRecursive(
  dir: string,
  predicate: (filePath: string) => boolean,
): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        results.push(...(await collectFilesRecursive(fullPath, predicate)));
      }
    } else if (entry.isFile() && predicate(fullPath)) {
      results.push(fullPath);
    }
  }

  return results.sort(compareCodeUnits);
}

function sourcePathToDtsRelative(sourcePath: string, rootDir: string): string {
  const rel = path.relative(rootDir, sourcePath);
  if (DTS_EXT_RE.test(rel)) {
    return rel;
  }
  if (rel.endsWith(".mts")) {
    return `${rel.slice(0, -4)}.d.mts`;
  }
  if (rel.endsWith(".cts")) {
    return `${rel.slice(0, -4)}.d.cts`;
  }
  if (rel.endsWith(".tsx")) {
    return `${rel.slice(0, -4)}.d.ts`;
  }
  if (rel.endsWith(".ts")) {
    return `${rel.slice(0, -3)}.d.ts`;
  }
  return rel;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function isExternalDtsSpecifier(
  specifier: string,
  importer: string | undefined,
  internalDirs: readonly string[],
): boolean {
  if (importer === undefined) {
    return false;
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return false;
  }
  if (path.isAbsolute(specifier)) {
    return !internalDirs.some((dir) => isPathInside(specifier, dir));
  }
  return true;
}

async function bundleEntryDts(
  entryDtsPath: string,
  internalRootDir: string,
  cwd: string,
): Promise<string> {
  const realRootDir = await realpath(internalRootDir);
  const internalDirs =
    realRootDir === internalRootDir ? [internalRootDir] : [internalRootDir, realRootDir];

  const bundle = await rolldown({
    input: entryDtsPath,
    cwd,
    logLevel: "silent",
    external: (id, importer) => isExternalDtsSpecifier(id, importer, internalDirs),
    plugins: [
      dts({
        dtsOnly: true,
        tsconfig: false,
        generator: "oxc",
      }),
    ],
  });

  try {
    const output = await bundle.generate({
      format: "es",
      entryFileNames: "[name].d.ts",
    });

    const chunks = output.output
      .filter((item): item is Extract<typeof item, { type: "chunk" }> => item.type === "chunk")
      .map((chunk) => chunk.code);

    return chunks.join("\n\n");
  } finally {
    await bundle.close();
  }
}

async function resolveProgramRootDir(
  compiler: string,
  tsconfigPath: string,
  pkgDir: string,
  workspaceRoot: string,
): Promise<string> {
  const listResult = await runCompiler(
    compiler,
    [
      "-p",
      tsconfigPath,
      "--listFilesOnly",
      "--noEmit",
      "true",
      "--composite",
      "false",
      "--incremental",
      "false",
    ],
    pkgDir,
  );

  const sourceDirs: string[] = [pkgDir];
  for (const rawLine of listResult.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !path.isAbsolute(line)) {
      continue;
    }
    if (DTS_EXT_RE.test(line) || hasNodeModulesSegment(line)) {
      continue;
    }
    sourceDirs.push(path.dirname(line));
  }

  if (sourceDirs.length === 1 && listResult.exitCode !== 0) {
    return commonAncestorDir([pkgDir, workspaceRoot]);
  }

  return commonAncestorDir(sourceDirs);
}

interface EmitResult {
  readonly outDir: string;
  readonly rootDir: string;
  readonly dtsFiles: readonly string[];
  readonly warnings: readonly string[];
}

async function emitPackageDeclarations(
  pkg: DiscoveredPackage,
  workspaceRoot: string,
  tmpDir: string,
  compiler: string,
  stripInternal: boolean,
): Promise<EmitResult> {
  const outDir = path.join(tmpDir, "out");
  const warnings: string[] = [];

  if (pkg.tsconfigPath !== null) {
    const tsconfigPath = pkg.tsconfigPath;
    const rootDir = await resolveProgramRootDir(compiler, tsconfigPath, pkg.dir, workspaceRoot);

    const runResult = await runCompiler(
      compiler,
      [
        "-p",
        tsconfigPath,
        "--noEmit",
        "false",
        "--declaration",
        "true",
        "--emitDeclarationOnly",
        "true",
        "--declarationMap",
        "false",
        "--sourceMap",
        "false",
        "--composite",
        "false",
        "--incremental",
        "false",
        "--noEmitOnError",
        "false",
        "--stripInternal",
        stripInternal ? "true" : "false",
        "--outDir",
        outDir,
        "--rootDir",
        rootDir,
      ],
      pkg.dir,
    );

    const dtsFiles = await collectFilesRecursive(outDir, (filePath) => DTS_EXT_RE.test(filePath));
    appendCompilerWarning(warnings, pkg.name, runResult, dtsFiles.length);

    return { outDir, rootDir, dtsFiles, warnings };
  }

  const sourceFiles = await collectFilesRecursive(
    pkg.dir,
    (filePath) =>
      TS_SOURCE_RE.test(filePath) && !DTS_EXT_RE.test(filePath) && !TEST_SOURCE_RE.test(filePath),
  );

  if (sourceFiles.length === 0) {
    warnings.push(`${pkg.name}: no TypeScript source files found`);
    return { outDir, rootDir: pkg.dir, dtsFiles: [], warnings };
  }

  const tmpTsconfigPath = path.join(tmpDir, "tsconfig.json");
  const tmpTsconfig = {
    compilerOptions: {
      target: "ESNext",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      esModuleInterop: true,
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      declarationMap: false,
      sourceMap: false,
      composite: false,
      incremental: false,
      noEmitOnError: false,
      stripInternal,
      outDir,
      rootDir: pkg.dir,
    },
    files: sourceFiles,
  };
  await writeFile(tmpTsconfigPath, JSON.stringify(tmpTsconfig, null, 2), "utf8");

  const runResult = await runCompiler(compiler, ["-p", tmpTsconfigPath], pkg.dir);
  const dtsFiles = await collectFilesRecursive(outDir, (filePath) => DTS_EXT_RE.test(filePath));
  appendCompilerWarning(warnings, pkg.name, runResult, dtsFiles.length);

  return { outDir, rootDir: pkg.dir, dtsFiles, warnings };
}

async function extractPackage(
  pkg: DiscoveredPackage,
  workspaceRoot: string,
  compiler: string,
  options: ExtractOptions,
): Promise<PackageExtractionResult> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "signatures-"));
  const warnings: string[] = [];

  try {
    const allPrebuiltDtsEntries =
      options.scope === "public" &&
      pkg.entryPoints.length > 0 &&
      pkg.entryPoints.every((entry) => DTS_EXT_RE.test(entry.sourcePath));

    const emitted = allPrebuiltDtsEntries
      ? { outDir: tmpDir, rootDir: pkg.dir, dtsFiles: [], warnings: [] }
      : await emitPackageDeclarations(pkg, workspaceRoot, tmpDir, compiler, options.stripInternal);
    warnings.push(...emitted.warnings);

    const files: ExtractedFile[] = [];

    if (options.scope === "all") {
      for (const dtsPath of emitted.dtsFiles) {
        if (TEST_DTS_RE.test(dtsPath)) {
          continue;
        }
        const relFromRoot = path.relative(emitted.outDir, dtsPath);
        const originalPath = path.join(emitted.rootDir, relFromRoot);
        if (!isPathInside(originalPath, pkg.dir)) {
          continue;
        }
        const mappedWorkspacePath = toPosixPath(path.relative(workspaceRoot, originalPath));
        const raw = await readFile(dtsPath, "utf8");
        const content = transformDeclaration(raw, {
          comments: options.comments,
          clean: options.clean,
        });
        files.push({
          relativePath: mappedWorkspacePath,
          content,
        });
      }
    } else {
      if (pkg.entryPoints.length === 0) {
        warnings.push(`${pkg.name}: no entry points found for public scope extraction`);
      }

      for (const entry of pkg.entryPoints) {
        if (DTS_EXT_RE.test(entry.sourcePath)) {
          const bundled = await bundleEntryDts(entry.sourcePath, pkg.dir, pkg.dir);
          const content = transformDeclaration(bundled, {
            comments: options.comments,
            clean: options.clean,
          });
          files.push({
            relativePath: entry.relativeSourcePath,
            content,
          });
          continue;
        }

        const relDts = sourcePathToDtsRelative(entry.sourcePath, emitted.rootDir);
        const emittedEntryDts = path.join(emitted.outDir, relDts);

        if (!(await fileExists(emittedEntryDts))) {
          warnings.push(
            `${pkg.name}: declaration was not emitted for entry point ${entry.relativeSourcePath}`,
          );
          continue;
        }

        const bundled = await bundleEntryDts(emittedEntryDts, emitted.outDir, pkg.dir);
        const content = transformDeclaration(bundled, {
          comments: options.comments,
          clean: options.clean,
        });
        const relativePath = toPosixPath(
          path.relative(workspaceRoot, path.join(emitted.rootDir, relDts)),
        );
        files.push({
          relativePath,
          content,
        });
      }
    }

    files.sort((a, b) => compareCodeUnits(a.relativePath, b.relativePath));

    return {
      packageName: pkg.name,
      packageDir: pkg.dir,
      relativeDir: pkg.relativeDir,
      files,
      warnings,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export async function extractSignatures(options: ExtractOptions): Promise<ExtractionResult> {
  const cwd = path.resolve(options.cwd);
  const discovered = await discoverPackages({
    cwd,
    targets: options.packages,
  });
  const compiler = await resolveCompiler(cwd, options.compiler);

  const packages: PackageExtractionResult[] = [];
  const allWarnings: string[] = [];

  for (const pkg of discovered) {
    const pkgResult = await extractPackage(pkg, cwd, compiler, options);
    packages.push(pkgResult);
    allWarnings.push(...pkgResult.warnings);
  }

  return {
    cwd,
    scope: options.scope,
    packages,
    warnings: allWarnings,
  };
}
