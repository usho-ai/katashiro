import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { findWorkspaceRoot } from "@katashiro/find-workspace-root";
import { parseSync } from "oxc-parser";

import { discoverPackages } from "./discover.ts";
import type {
  CollectUsageOptions,
  DiscoveredPackage,
  PackageUsage,
  SubpathUsage,
  UsageCollectionResult,
} from "./types.ts";

const USAGE_SOURCE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;
const DTS_EXT_RE = /\.d\.[cm]?ts$/i;
const TEST_SOURCE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]s|[tj]sx)$/i;
const IGNORED_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git"]);

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

async function collectConsumerSourceFiles(dir: string): Promise<string[]> {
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
        results.push(...(await collectConsumerSourceFiles(fullPath)));
      }
    } else if (
      entry.isFile() &&
      USAGE_SOURCE_RE.test(fullPath) &&
      !DTS_EXT_RE.test(fullPath) &&
      !TEST_SOURCE_RE.test(fullPath)
    ) {
      results.push(fullPath);
    }
  }

  return results.sort(compareCodeUnits);
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string"
  );
}

function getStringLiteralValue(node: unknown): string | null {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral") {
    const expressions = node.expressions;
    const quasis = node.quasis;
    if (Array.isArray(expressions) && expressions.length === 0 && Array.isArray(quasis)) {
      const first = quasis[0];
      if (isAstNode(first) && isAstNode(first.value) && typeof first.value.cooked === "string") {
        return first.value.cooked;
      }
    }
  }
  return null;
}

function getModuleExportName(node: unknown): string | null {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return null;
}

function getRootQualifierName(node: unknown): string | null {
  if (!isAstNode(node)) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "TSQualifiedName") {
    return getRootQualifierName(node.left);
  }
  return null;
}

interface MutableSubpathUsage {
  kind: "all" | "named";
  readonly names: Set<string>;
  readonly usedBy: Set<string>;
}

interface MutablePackageUsage {
  readonly usedBy: Set<string>;
  readonly subpaths: Map<string, MutableSubpathUsage>;
}

interface ResolvedSpecifier {
  readonly pkg: DiscoveredPackage;
  readonly subpath: string;
}

function resolveWorkspaceSpecifier(
  specifier: string,
  targetPackagesByName: ReadonlyMap<string, DiscoveredPackage>,
  sortedPackageNames: readonly string[],
): ResolvedSpecifier | null {
  const exact = targetPackagesByName.get(specifier);
  if (exact !== undefined) {
    return { pkg: exact, subpath: "." };
  }

  for (const pkgName of sortedPackageNames) {
    if (specifier.startsWith(`${pkgName}/`)) {
      const pkg = targetPackagesByName.get(pkgName);
      if (pkg !== undefined) {
        return { pkg, subpath: `./${specifier.slice(pkgName.length + 1)}` };
      }
    }
  }

  return null;
}

export async function collectUsage(options: CollectUsageOptions): Promise<UsageCollectionResult> {
  const cwd = path.resolve(options.cwd);
  const workspaceRoot =
    (await findWorkspaceRoot({ cwd, includeTsconfigOnly: true }))?.rootDir ?? cwd;
  const allPackages = await discoverPackages({ cwd });

  const targetPackages =
    options.packages && options.packages.length > 0
      ? await discoverPackages({ cwd, targets: options.packages })
      : allPackages;

  const consumerPackages =
    options.consumers && options.consumers.length > 0
      ? await discoverPackages({ cwd, targets: options.consumers })
      : allPackages;

  const targetPackagesByName = new Map<string, DiscoveredPackage>();
  for (const pkg of targetPackages) {
    targetPackagesByName.set(pkg.name, pkg);
  }

  const sortedTargetNames = [...targetPackagesByName.keys()].sort(
    (a, b) => b.length - a.length || compareCodeUnits(a, b),
  );

  const usageMap = new Map<string, MutablePackageUsage>();
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();

  const addWarning = (message: string): void => {
    if (!seenWarnings.has(message)) {
      seenWarnings.add(message);
      warnings.push(message);
    }
  };

  const recordUsage = (
    consumerName: string,
    specifier: string,
    mode: { readonly kind: "all" } | { readonly kind: "named"; readonly name: string },
  ): void => {
    const resolved = resolveWorkspaceSpecifier(specifier, targetPackagesByName, sortedTargetNames);
    if (resolved === null) {
      return;
    }
    if (resolved.pkg.name === consumerName) {
      return;
    }

    const hasMappedEntry = resolved.pkg.entryPoints.some(
      (entry) => entry.exportPath === resolved.subpath,
    );
    if (!hasMappedEntry) {
      addWarning(
        `${consumerName}: imports unmapped subpath "${resolved.subpath}" from ${resolved.pkg.name}`,
      );
      return;
    }

    let pkgUsage = usageMap.get(resolved.pkg.name);
    if (!pkgUsage) {
      pkgUsage = { usedBy: new Set<string>(), subpaths: new Map<string, MutableSubpathUsage>() };
      usageMap.set(resolved.pkg.name, pkgUsage);
    }
    pkgUsage.usedBy.add(consumerName);

    let subUsage = pkgUsage.subpaths.get(resolved.subpath);
    if (!subUsage) {
      subUsage = { kind: "named", names: new Set<string>(), usedBy: new Set<string>() };
      pkgUsage.subpaths.set(resolved.subpath, subUsage);
    }
    subUsage.usedBy.add(consumerName);

    if (mode.kind === "all") {
      subUsage.kind = "all";
      subUsage.names.clear();
    } else if (subUsage.kind === "named") {
      subUsage.names.add(mode.name);
    }
  };

  for (const consumer of consumerPackages) {
    const files = await collectConsumerSourceFiles(consumer.dir);
    for (const filePath of files) {
      const relFilePath = toPosixPath(path.relative(workspaceRoot, filePath));
      const content = await readFile(filePath, "utf8");
      const parsed = parseSync(filePath, content);

      const visit = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) {
            visit(item);
          }
          return;
        }
        if (!isAstNode(node)) {
          return;
        }

        switch (node.type) {
          case "ImportDeclaration": {
            const spec = getStringLiteralValue(node.source);
            const specifiers = node.specifiers;
            if (spec !== null && Array.isArray(specifiers) && specifiers.length > 0) {
              for (const item of specifiers) {
                if (!isAstNode(item)) {
                  continue;
                }
                if (item.type === "ImportNamespaceSpecifier") {
                  recordUsage(consumer.name, spec, { kind: "all" });
                } else if (item.type === "ImportDefaultSpecifier") {
                  recordUsage(consumer.name, spec, { kind: "named", name: "default" });
                } else if (item.type === "ImportSpecifier") {
                  const importedName = getModuleExportName(item.imported);
                  if (importedName !== null) {
                    recordUsage(consumer.name, spec, { kind: "named", name: importedName });
                  }
                }
              }
            }
            return;
          }
          case "ExportNamedDeclaration": {
            const spec = getStringLiteralValue(node.source);
            const specifiers = node.specifiers;
            if (spec !== null && Array.isArray(specifiers)) {
              for (const item of specifiers) {
                if (!isAstNode(item) || item.type !== "ExportSpecifier") {
                  continue;
                }
                const localName = getModuleExportName(item.local);
                if (localName !== null) {
                  recordUsage(consumer.name, spec, { kind: "named", name: localName });
                }
              }
              return;
            }
            break;
          }
          case "ExportAllDeclaration": {
            const spec = getStringLiteralValue(node.source);
            if (spec !== null) {
              recordUsage(consumer.name, spec, { kind: "all" });
            }
            return;
          }
          case "TSImportEqualsDeclaration": {
            const moduleRef = node.moduleReference;
            if (isAstNode(moduleRef) && moduleRef.type === "TSExternalModuleReference") {
              const spec = getStringLiteralValue(moduleRef.expression);
              if (spec !== null) {
                recordUsage(consumer.name, spec, { kind: "all" });
              }
            }
            return;
          }
          case "TSImportType": {
            const spec = getStringLiteralValue(node.source);
            if (spec !== null) {
              const qualifierName = getRootQualifierName(node.qualifier);
              if (qualifierName !== null) {
                recordUsage(consumer.name, spec, { kind: "named", name: qualifierName });
              } else {
                recordUsage(consumer.name, spec, { kind: "all" });
              }
            }
            break;
          }
          case "TSModuleDeclaration": {
            const spec = getStringLiteralValue(node.id);
            if (spec !== null) {
              recordUsage(consumer.name, spec, { kind: "all" });
            }
            break;
          }
          case "ImportExpression": {
            const spec = getStringLiteralValue(node.source);
            if (spec !== null) {
              recordUsage(consumer.name, spec, { kind: "all" });
            } else {
              addWarning(`${consumer.name}: non-literal dynamic import in ${relFilePath}`);
            }
            break;
          }
          case "CallExpression": {
            const callee = node.callee;
            const args = node.arguments;
            if (
              isAstNode(callee) &&
              callee.type === "Identifier" &&
              callee.name === "require" &&
              Array.isArray(args) &&
              args.length > 0
            ) {
              const spec = getStringLiteralValue(args[0]);
              if (spec !== null) {
                recordUsage(consumer.name, spec, { kind: "all" });
              }
            }
            break;
          }
          default:
            break;
        }

        for (const value of Object.values(node)) {
          if (typeof value === "object" && value !== null) {
            visit(value);
          }
        }
      };

      visit(parsed.program);
    }
  }

  const byPackage: Record<string, PackageUsage> = {};
  for (const pkgName of [...usageMap.keys()].sort(compareCodeUnits)) {
    const raw = usageMap.get(pkgName);
    if (!raw) {
      continue;
    }
    const subpaths: Record<string, SubpathUsage> = {};
    for (const subpath of [...raw.subpaths.keys()].sort(compareCodeUnits)) {
      const sub = raw.subpaths.get(subpath);
      if (!sub) {
        continue;
      }
      const usedBy = [...sub.usedBy].sort(compareCodeUnits);
      subpaths[subpath] =
        sub.kind === "all"
          ? { kind: "all", usedBy }
          : { kind: "named", names: [...sub.names].sort(compareCodeUnits), usedBy };
    }
    byPackage[pkgName] = {
      usedBy: [...raw.usedBy].sort(compareCodeUnits),
      subpaths,
    };
  }

  return { byPackage, warnings };
}
