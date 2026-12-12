import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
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

import { findWorkspaceRoot } from "@katashiro/find-workspace-root";
import { parseSync } from "oxc-parser";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";

import { discoverPackages } from "./discover.ts";
import { transformDeclarationDetailed, transformSkeletonDetailed } from "./transform.ts";
import type {
  DiscoveredEntryPoint,
  DiscoveredPackage,
  ExtractedFile,
  ExtractionResult,
  ExtractOptions,
  PackageExtractionResult,
  PackageUsage,
} from "./types.ts";
import { collectUsage } from "./usage.ts";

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

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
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
  let current = safeRealpath(first);
  for (const rawDir of rest) {
    const target = safeRealpath(rawDir);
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

function collectExportedNamesFromDts(source: string): Set<string> {
  const parsed = parseSync("bundle.d.ts", source);
  const exported = new Set<string>();
  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.exportName.kind === "Default") {
        exported.add("default");
      } else if (entry.exportName.name !== null) {
        exported.add(entry.exportName.name);
      }
    }
  }
  return exported;
}

async function bundleNamedSymbolsFromDts(
  fullBundle: string,
  requestedNames: readonly string[],
  tmpDir: string,
  index: number,
  pkgDir: string,
  pkgName: string,
  subpath: string,
  warnings: string[],
): Promise<string | null> {
  const exportedNames = collectExportedNamesFromDts(fullBundle);
  const validNames: string[] = [];

  for (const name of requestedNames) {
    if (exportedNames.has(name)) {
      validNames.push(name);
    } else {
      warnings.push(`${pkgName}: consumer imports missing symbol "${name}" from "${subpath}"`);
    }
  }

  if (validNames.length === 0) {
    return null;
  }

  const targetFilename = `__used_target_${index}.d.ts`;
  const targetPath = path.join(tmpDir, targetFilename);
  const virtualEntryPath = path.join(tmpDir, `__used_entry_${index}.d.ts`);

  await writeFile(targetPath, fullBundle, "utf8");

  const reExportLines: string[] = [];
  const nonDefaultNames = validNames.filter((name) => name !== "default");
  if (nonDefaultNames.length > 0) {
    reExportLines.push(`export { ${nonDefaultNames.join(", ")} } from "./${targetFilename}";`);
  }
  if (validNames.includes("default")) {
    reExportLines.push(`export { default } from "./${targetFilename}";`);
  }

  await writeFile(virtualEntryPath, `${reExportLines.join("\n")}\n`, "utf8");
  return bundleEntryDts(virtualEntryPath, tmpDir, pkgDir);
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

  const sourceDirs: string[] = [safeRealpath(pkgDir)];
  for (const rawLine of listResult.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !path.isAbsolute(line)) {
      continue;
    }
    if (DTS_EXT_RE.test(line) || hasNodeModulesSegment(line)) {
      continue;
    }
    sourceDirs.push(path.dirname(safeRealpath(line)));
  }

  if (sourceDirs.length === 1 && listResult.exitCode !== 0) {
    return commonAncestorDir([safeRealpath(pkgDir), safeRealpath(workspaceRoot)]);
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
  const realTmpDir = safeRealpath(tmpDir);
  const realPkgDir = safeRealpath(pkg.dir);
  const outDir = path.join(realTmpDir, "out");
  const warnings: string[] = [];

  let tsconfigPath = pkg.tsconfigPath !== null ? safeRealpath(pkg.tsconfigPath) : null;

  if (tsconfigPath === null) {
    const sourceFiles = (
      await collectFilesRecursive(
        realPkgDir,
        (filePath) =>
          TS_SOURCE_RE.test(filePath) &&
          !DTS_EXT_RE.test(filePath) &&
          !TEST_SOURCE_RE.test(filePath),
      )
    ).map(safeRealpath);

    if (sourceFiles.length === 0) {
      warnings.push(`${pkg.name}: no TypeScript source files found`);
      return { outDir, rootDir: realPkgDir, dtsFiles: [], warnings };
    }

    const tmpTsconfigPath = path.join(realTmpDir, "tsconfig.json");
    const tmpTsconfig = {
      compilerOptions: {
        target: "ESNext",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        esModuleInterop: true,
      },
      files: sourceFiles,
    };
    await writeFile(tmpTsconfigPath, JSON.stringify(tmpTsconfig, null, 2), "utf8");
    tsconfigPath = tmpTsconfigPath;
  }

  const rootDir = await resolveProgramRootDir(compiler, tsconfigPath, realPkgDir, workspaceRoot);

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
    realPkgDir,
  );

  const dtsFiles = await collectFilesRecursive(outDir, (filePath) => DTS_EXT_RE.test(filePath));
  appendCompilerWarning(warnings, pkg.name, runResult, dtsFiles.length);

  return { outDir, rootDir, dtsFiles, warnings };
}

function pushTransformedDeclaration(
  files: ExtractedFile[],
  warnings: string[],
  pkgName: string,
  relativePath: string,
  source: string,
  options: Pick<ExtractOptions, "comments" | "clean">,
): void {
  try {
    const transformed = transformDeclarationDetailed(
      source,
      {
        comments: options.comments,
        clean: options.clean,
      },
      relativePath,
    );
    files.push({
      relativePath,
      content: transformed.content,
      declarations: transformed.declarations,
      exports: transformed.exports,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`${pkgName}: failed to parse ${relativePath}: ${message}`);
  }
}

async function extractPackageSkeleton(
  pkg: DiscoveredPackage,
  workspaceRoot: string,
  options: ExtractOptions,
): Promise<PackageExtractionResult> {
  const sourceFiles = await collectFilesRecursive(
    pkg.dir,
    (filePath) =>
      TS_SOURCE_RE.test(filePath) && !DTS_EXT_RE.test(filePath) && !TEST_SOURCE_RE.test(filePath),
  );

  const files: ExtractedFile[] = [];
  const warnings: string[] = [];
  for (const filePath of sourceFiles) {
    const relativePath = toPosixPath(path.relative(workspaceRoot, filePath));
    const raw = await readFile(filePath, "utf8");
    try {
      const transformed = transformSkeletonDetailed(
        raw,
        filePath,
        {
          comments: options.comments,
          clean: options.clean,
          stripInternal: options.stripInternal,
          exportsOnly: options.scope === "exports",
        },
        relativePath,
      );
      if (options.scope === "exports" && transformed.content.length === 0) {
        continue;
      }
      files.push({
        relativePath,
        content: transformed.content,
        declarations: transformed.declarations,
        exports: transformed.exports,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`${pkg.name}: failed to parse ${relativePath}: ${message}`);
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
}

async function resolveEntryDtsBundle(
  entry: DiscoveredEntryPoint,
  pkg: DiscoveredPackage,
  emitted: EmitResult,
  realWorkspaceRoot: string,
  warnings: string[],
): Promise<{ readonly relativePath: string; readonly bundled: string } | null> {
  if (DTS_EXT_RE.test(entry.sourcePath)) {
    const bundled = await bundleEntryDts(entry.sourcePath, pkg.dir, pkg.dir);
    return { relativePath: entry.relativeSourcePath, bundled };
  }

  const relDts = sourcePathToDtsRelative(safeRealpath(entry.sourcePath), emitted.rootDir);
  const emittedEntryDts = path.join(emitted.outDir, relDts);

  if (!(await fileExists(emittedEntryDts))) {
    warnings.push(
      `${pkg.name}: declaration was not emitted for entry point ${entry.relativeSourcePath}`,
    );
    return null;
  }

  const bundled = await bundleEntryDts(emittedEntryDts, emitted.outDir, pkg.dir);
  const relativePath = toPosixPath(
    path.relative(realWorkspaceRoot, path.join(emitted.rootDir, relDts)),
  );
  return { relativePath, bundled };
}

async function extractPackage(
  pkg: DiscoveredPackage,
  workspaceRoot: string,
  compiler: string,
  options: ExtractOptions,
  pkgUsage?: PackageUsage,
): Promise<PackageExtractionResult> {
  const realWorkspaceRoot = safeRealpath(workspaceRoot);
  const realPkgDir = safeRealpath(pkg.dir);

  if (options.scope === "used") {
    const resolvedUsage: PackageUsage = pkgUsage ?? { usedBy: [], subpaths: {} };
    const usedSubpaths = Object.entries(resolvedUsage.subpaths);
    if (usedSubpaths.length === 0) {
      return {
        packageName: pkg.name,
        packageDir: pkg.dir,
        relativeDir: pkg.relativeDir,
        files: [],
        warnings: [],
        usage: resolvedUsage,
      };
    }

    const usedEntries: {
      readonly subpath: string;
      readonly entry: DiscoveredEntryPoint;
      readonly usage: PackageUsage["subpaths"][string];
    }[] = [];
    for (const [subpath, subUsage] of usedSubpaths) {
      const entry = pkg.entryPoints.find((item) => item.exportPath === subpath);
      if (entry !== undefined) {
        usedEntries.push({ subpath, entry, usage: subUsage });
      }
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "signatures-"));
    const warnings: string[] = [];

    try {
      const allPrebuiltDtsEntries =
        usedEntries.length > 0 &&
        usedEntries.every(({ entry }) => DTS_EXT_RE.test(entry.sourcePath));

      const emitted: EmitResult = allPrebuiltDtsEntries
        ? { outDir: tmpDir, rootDir: realPkgDir, dtsFiles: [], warnings: [] }
        : await emitPackageDeclarations(
            pkg,
            workspaceRoot,
            tmpDir,
            compiler,
            options.stripInternal,
          );
      warnings.push(...emitted.warnings);

      const files: ExtractedFile[] = [];
      let virtualIdx = 0;

      for (const { subpath, entry, usage: subUsage } of usedEntries) {
        const entryResult = await resolveEntryDtsBundle(
          entry,
          pkg,
          emitted,
          realWorkspaceRoot,
          warnings,
        );
        if (entryResult === null) {
          continue;
        }

        let finalDts: string | null = entryResult.bundled;
        if (subUsage.kind === "named") {
          finalDts = await bundleNamedSymbolsFromDts(
            entryResult.bundled,
            subUsage.names,
            tmpDir,
            virtualIdx,
            pkg.dir,
            pkg.name,
            subpath,
            warnings,
          );
          virtualIdx += 1;
        }

        if (finalDts === null) {
          continue;
        }

        pushTransformedDeclaration(
          files,
          warnings,
          pkg.name,
          entryResult.relativePath,
          finalDts,
          options,
        );
      }

      files.sort((a, b) => compareCodeUnits(a.relativePath, b.relativePath));

      return {
        packageName: pkg.name,
        packageDir: pkg.dir,
        relativeDir: pkg.relativeDir,
        files,
        warnings,
        usage: resolvedUsage,
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "signatures-"));
  const warnings: string[] = [];

  try {
    const allPrebuiltDtsEntries =
      options.scope === "public" &&
      pkg.entryPoints.length > 0 &&
      pkg.entryPoints.every((entry) => DTS_EXT_RE.test(entry.sourcePath));

    const emitted: EmitResult = allPrebuiltDtsEntries
      ? { outDir: tmpDir, rootDir: realPkgDir, dtsFiles: [], warnings: [] }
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
        if (!isPathInside(originalPath, realPkgDir)) {
          continue;
        }
        const mappedWorkspacePath = toPosixPath(path.relative(realWorkspaceRoot, originalPath));
        const raw = await readFile(dtsPath, "utf8");
        pushTransformedDeclaration(files, warnings, pkg.name, mappedWorkspacePath, raw, options);
      }
    } else {
      if (pkg.entryPoints.length === 0) {
        warnings.push(`${pkg.name}: no entry points found for public scope extraction`);
      }

      for (const entry of pkg.entryPoints) {
        const entryResult = await resolveEntryDtsBundle(
          entry,
          pkg,
          emitted,
          realWorkspaceRoot,
          warnings,
        );
        if (entryResult === null) {
          continue;
        }
        pushTransformedDeclaration(
          files,
          warnings,
          pkg.name,
          entryResult.relativePath,
          entryResult.bundled,
          options,
        );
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
  const requestedCwd = path.resolve(options.cwd);
  const workspaceRoot =
    (await findWorkspaceRoot({ cwd: requestedCwd, includeTsconfigOnly: true }))?.rootDir ??
    requestedCwd;
  const emit = options.emit ?? "dts";

  if (emit === "skeleton") {
    if (options.scope !== "all" && options.scope !== "exports") {
      throw new Error(
        `emit "skeleton" is only supported with scope "all" or "exports" (got "${options.scope}")`,
      );
    }
    if (options.usedBy && options.usedBy.length > 0) {
      throw new Error(`emit "skeleton" cannot be combined with usedBy`);
    }

    const discovered = await discoverPackages({
      cwd: requestedCwd,
      targets: options.packages,
    });
    const warnings: string[] = [];
    if (options.compiler) {
      warnings.push(`--compiler is ignored when emit is "skeleton"`);
    }

    const packages: PackageExtractionResult[] = [];
    for (const pkg of discovered) {
      const pkgResult = await extractPackageSkeleton(pkg, workspaceRoot, options);
      packages.push(pkgResult);
      warnings.push(...pkgResult.warnings);
    }

    return {
      cwd: workspaceRoot,
      scope: options.scope,
      emit,
      packages,
      warnings,
    };
  }

  if (options.scope === "exports") {
    throw new Error(`scope "exports" is only supported with emit "skeleton"`);
  }

  const allWorkspacePackages = await discoverPackages({ cwd: requestedCwd });
  const discovered = await discoverPackages({
    cwd: requestedCwd,
    targets: options.packages,
  });

  const allWarnings: string[] = [];
  let usageByPackage: Readonly<Record<string, PackageUsage>> | undefined;

  if (options.scope === "used") {
    if (allWorkspacePackages.length <= 1 && (!options.usedBy || options.usedBy.length === 0)) {
      throw new Error(
        `scope "used" requires a monorepo with consumer packages (found ${allWorkspacePackages.length} package)`,
      );
    }
    const usageResult = await collectUsage({
      cwd: requestedCwd,
      packages: options.packages,
      consumers: options.usedBy,
    });
    usageByPackage = usageResult.byPackage;
    allWarnings.push(...usageResult.warnings);
  }

  const compiler = await resolveCompiler(workspaceRoot, options.compiler);
  const packages: PackageExtractionResult[] = [];

  for (const pkg of discovered) {
    const pkgResult = await extractPackage(
      pkg,
      workspaceRoot,
      compiler,
      options,
      usageByPackage?.[pkg.name],
    );
    packages.push(pkgResult);
    allWarnings.push(...pkgResult.warnings);
  }

  return {
    cwd: workspaceRoot,
    scope: options.scope,
    emit,
    packages,
    warnings: allWarnings,
  };
}
