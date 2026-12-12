import type {
  DeclarationKind,
  ExtractedDeclaration,
  ExtractedExport,
  Position,
  Range,
} from "./types.ts";

type AstNode = Record<string, unknown>;

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string"
  );
}

function getSpan(node: AstNode): { readonly start: number; readonly end: number } | null {
  const start = node.start;
  const end = node.end;
  if (typeof start === "number" && typeof end === "number") {
    return { start, end };
  }
  return null;
}

function getIdentifierName(node: unknown): string | null {
  if (isAstNode(node) && node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  return null;
}

function getExportIdentifierOrLiteral(node: unknown): string | null {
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

class LineIndex {
  private readonly lineStarts: readonly number[];

  constructor(source: string) {
    const starts: number[] = [0];
    for (let i = 0; i < source.length; i += 1) {
      const code = source.charCodeAt(i);
      if (code === 10 || code === 0x2028 || code === 0x2029) {
        starts.push(i + 1);
      } else if (code === 13) {
        if (source.charCodeAt(i + 1) === 10) {
          i += 1;
        }
        starts.push(i + 1);
      }
    }
    this.lineStarts = starts;
  }

  offsetToPosition(offset: number): Position {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      const midStart = this.lineStarts[mid];
      if (midStart !== undefined && midStart <= offset) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    const lineStart = this.lineStarts[low] ?? 0;
    return {
      line: low + 1,
      column: offset - lineStart + 1,
    };
  }

  spanToRange(start: number, end: number): Range {
    return {
      start: this.offsetToPosition(start),
      end: this.offsetToPosition(end),
    };
  }
}

interface BindingSpan {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

function collectPatternBindingSpans(pattern: unknown, out: BindingSpan[]): void {
  if (!isAstNode(pattern)) {
    return;
  }
  switch (pattern.type) {
    case "Identifier": {
      const span = getSpan(pattern);
      if (typeof pattern.name === "string" && span !== null) {
        out.push({ name: pattern.name, start: span.start, end: span.end });
      }
      return;
    }
    case "AssignmentPattern": {
      collectPatternBindingSpans(pattern.left, out);
      return;
    }
    case "RestElement": {
      collectPatternBindingSpans(pattern.argument, out);
      return;
    }
    case "ArrayPattern": {
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) {
          collectPatternBindingSpans(el, out);
        }
      }
      return;
    }
    case "ObjectPattern": {
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAstNode(prop)) {
            continue;
          }
          if (prop.type === "RestElement") {
            collectPatternBindingSpans(prop.argument, out);
          } else if (prop.type === "Property") {
            collectPatternBindingSpans(prop.value, out);
          }
        }
      }
      return;
    }
    default:
      return;
  }
}

export interface RawDeclarationEntry {
  readonly kind: DeclarationKind;
  readonly name: string | null;
  readonly start: number;
  readonly end: number;
  readonly range: Range;
  readonly text: string;
}

interface SurvivalFilter {
  readonly strippedInternalIndices: ReadonlySet<number>;
  readonly keptStmtIndices?: ReadonlySet<number>;
  readonly keptDeclaratorsByStmt?: ReadonlyMap<number, ReadonlySet<number>>;
}

function getModuleDeclarationName(node: AstNode): string | null {
  if (node.global === true) {
    return "global";
  }
  const id = node.id;
  if (!isAstNode(id)) {
    return null;
  }
  if (id.type === "Identifier" && typeof id.name === "string") {
    return id.name;
  }
  if (id.type === "Literal" && typeof id.value === "string") {
    return id.value;
  }
  return null;
}

function collectDeclarationFromNode(
  declNode: AstNode,
  outerSpan: { readonly start: number; readonly end: number },
  source: string,
  lineIndex: LineIndex,
  out: RawDeclarationEntry[],
  keptDeclarators?: ReadonlySet<number>,
): void {
  const pushEntry = (kind: DeclarationKind, name: string | null, start: number, end: number) => {
    out.push({
      kind,
      name,
      start,
      end,
      range: lineIndex.spanToRange(start, end),
      text: source.slice(start, end),
    });
  };

  switch (declNode.type) {
    case "FunctionDeclaration":
    case "TSDeclareFunction": {
      pushEntry("function", getIdentifierName(declNode.id), outerSpan.start, outerSpan.end);
      return;
    }
    case "ClassDeclaration": {
      pushEntry("class", getIdentifierName(declNode.id), outerSpan.start, outerSpan.end);
      return;
    }
    case "TSInterfaceDeclaration": {
      pushEntry("interface", getIdentifierName(declNode.id), outerSpan.start, outerSpan.end);
      return;
    }
    case "TSTypeAliasDeclaration": {
      pushEntry("type", getIdentifierName(declNode.id), outerSpan.start, outerSpan.end);
      return;
    }
    case "TSEnumDeclaration": {
      pushEntry("enum", getIdentifierName(declNode.id), outerSpan.start, outerSpan.end);
      return;
    }
    case "TSModuleDeclaration": {
      pushEntry("namespace", getModuleDeclarationName(declNode), outerSpan.start, outerSpan.end);
      return;
    }
    case "VariableDeclaration": {
      if (!Array.isArray(declNode.declarations)) {
        return;
      }
      const declarations = declNode.declarations;
      const singleDeclarator = declarations.length === 1;
      for (let declIndex = 0; declIndex < declarations.length; declIndex += 1) {
        if (keptDeclarators !== undefined && !keptDeclarators.has(declIndex)) {
          continue;
        }
        const decl = declarations[declIndex];
        if (!isAstNode(decl)) {
          continue;
        }
        const declSpan = getSpan(decl);
        if (declSpan === null) {
          continue;
        }
        const directName = getIdentifierName(decl.id);
        if (directName !== null) {
          const span = singleDeclarator ? outerSpan : declSpan;
          pushEntry("variable", directName, span.start, span.end);
        } else {
          const bindings: BindingSpan[] = [];
          collectPatternBindingSpans(decl.id, bindings);
          if (bindings.length === 1 && bindings[0] !== undefined) {
            const span = singleDeclarator ? outerSpan : declSpan;
            pushEntry("variable", bindings[0].name, span.start, span.end);
          } else if (bindings.length > 1) {
            for (const binding of bindings) {
              pushEntry("variable", binding.name, binding.start, binding.end);
            }
          } else {
            const span = singleDeclarator ? outerSpan : declSpan;
            pushEntry("variable", null, span.start, span.end);
          }
        }
      }
      return;
    }
    default:
      return;
  }
}

function collectDeclaredNamesInProgram(
  programBody: readonly unknown[],
  filter?: SurvivalFilter,
): Set<string> {
  const names = new Set<string>();
  for (let stmtIndex = 0; stmtIndex < programBody.length; stmtIndex += 1) {
    if (filter !== undefined) {
      if (filter.strippedInternalIndices.has(stmtIndex)) {
        continue;
      }
      if (filter.keptStmtIndices !== undefined && !filter.keptStmtIndices.has(stmtIndex)) {
        continue;
      }
    }
    const rawStmt = programBody[stmtIndex];
    if (!isAstNode(rawStmt)) {
      continue;
    }
    const stmt =
      (rawStmt.type === "ExportNamedDeclaration" || rawStmt.type === "ExportDefaultDeclaration") &&
      isAstNode(rawStmt.declaration)
        ? rawStmt.declaration
        : rawStmt;

    switch (stmt.type) {
      case "FunctionDeclaration":
      case "TSDeclareFunction":
      case "ClassDeclaration":
      case "TSInterfaceDeclaration":
      case "TSTypeAliasDeclaration":
      case "TSEnumDeclaration": {
        const name = getIdentifierName(stmt.id);
        if (name !== null) {
          names.add(name);
        }
        break;
      }
      case "TSModuleDeclaration": {
        const name = getModuleDeclarationName(stmt);
        if (name !== null) {
          names.add(name);
        }
        break;
      }
      case "VariableDeclaration": {
        if (Array.isArray(stmt.declarations)) {
          const keptDeclarators = filter?.keptDeclaratorsByStmt?.get(stmtIndex);
          for (let i = 0; i < stmt.declarations.length; i += 1) {
            if (keptDeclarators !== undefined && !keptDeclarators.has(i)) {
              continue;
            }
            const decl = stmt.declarations[i];
            if (isAstNode(decl)) {
              const bindings: BindingSpan[] = [];
              collectPatternBindingSpans(decl.id, bindings);
              for (const b of bindings) {
                names.add(b.name);
              }
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return names;
}

type ImportedBinding =
  | {
      readonly kind: "named";
      readonly importedName: string;
      readonly source: string;
    }
  | {
      readonly kind: "namespace";
      readonly source: string;
    };

function collectImportedBindings(
  programBody: readonly unknown[],
  filter?: SurvivalFilter,
): Map<string, ImportedBinding> {
  const bindings = new Map<string, ImportedBinding>();
  for (let stmtIndex = 0; stmtIndex < programBody.length; stmtIndex += 1) {
    if (filter !== undefined) {
      if (filter.strippedInternalIndices.has(stmtIndex)) {
        continue;
      }
      if (filter.keptStmtIndices !== undefined && !filter.keptStmtIndices.has(stmtIndex)) {
        const stmt = programBody[stmtIndex];
        if (!isAstNode(stmt) || stmt.type !== "ImportDeclaration") {
          continue;
        }
      }
    }
    const stmt = programBody[stmtIndex];
    if (!isAstNode(stmt)) {
      continue;
    }
    if (stmt.type === "ImportDeclaration") {
      if (!isAstNode(stmt.source) || typeof stmt.source.value !== "string") {
        continue;
      }
      const sourceSpecifier = stmt.source.value;
      const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
      for (const spec of specifiers) {
        if (!isAstNode(spec)) {
          continue;
        }
        const localName = getIdentifierName(spec.local);
        if (localName === null) {
          continue;
        }
        if (spec.type === "ImportDefaultSpecifier") {
          bindings.set(localName, {
            kind: "named",
            importedName: "default",
            source: sourceSpecifier,
          });
        } else if (spec.type === "ImportNamespaceSpecifier") {
          bindings.set(localName, {
            kind: "namespace",
            source: sourceSpecifier,
          });
        } else if (spec.type === "ImportSpecifier") {
          const importedName = getExportIdentifierOrLiteral(spec.imported);
          if (importedName !== null) {
            bindings.set(localName, {
              kind: "named",
              importedName,
              source: sourceSpecifier,
            });
          }
        }
      }
    } else if (
      stmt.type === "TSImportEqualsDeclaration" &&
      isAstNode(stmt.moduleReference) &&
      stmt.moduleReference.type === "TSExternalModuleReference" &&
      isAstNode(stmt.moduleReference.expression) &&
      typeof stmt.moduleReference.expression.value === "string"
    ) {
      const localName = getIdentifierName(stmt.id);
      if (localName !== null) {
        bindings.set(localName, {
          kind: "named",
          importedName: "=",
          source: stmt.moduleReference.expression.value,
        });
      }
    }
  }
  return bindings;
}

function makeExportFromImportedBinding(
  exportName: string,
  binding: ImportedBinding,
): ExtractedExport {
  if (binding.kind === "namespace") {
    return {
      kind: "star",
      exportName,
      source: binding.source,
    };
  }
  return {
    kind: "reexport",
    exportName,
    importedName: binding.importedName,
    source: binding.source,
  };
}

export function collectRawDeclarations(
  programBody: readonly unknown[],
  source: string,
  filter?: SurvivalFilter,
): readonly RawDeclarationEntry[] {
  const lineIndex = new LineIndex(source);
  const declaredNames = collectDeclaredNamesInProgram(programBody, filter);
  const importedBindings = collectImportedBindings(programBody, filter);
  const out: RawDeclarationEntry[] = [];

  for (let stmtIndex = 0; stmtIndex < programBody.length; stmtIndex += 1) {
    if (filter !== undefined) {
      if (filter.strippedInternalIndices.has(stmtIndex)) {
        continue;
      }
      if (filter.keptStmtIndices !== undefined && !filter.keptStmtIndices.has(stmtIndex)) {
        continue;
      }
    }

    const stmt = programBody[stmtIndex];
    if (!isAstNode(stmt)) {
      continue;
    }
    const stmtSpan = getSpan(stmt);
    if (stmtSpan === null) {
      continue;
    }

    if (stmt.type === "ExportNamedDeclaration") {
      if (isAstNode(stmt.declaration)) {
        collectDeclarationFromNode(stmt.declaration, stmtSpan, source, lineIndex, out);
      }
      continue;
    }

    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (
        isAstNode(decl) &&
        (decl.type === "FunctionDeclaration" ||
          decl.type === "TSDeclareFunction" ||
          decl.type === "ClassDeclaration" ||
          decl.type === "TSInterfaceDeclaration")
      ) {
        collectDeclarationFromNode(decl, stmtSpan, source, lineIndex, out);
      } else {
        const directName = getIdentifierName(decl);
        if (
          directName === null ||
          (!declaredNames.has(directName) && !importedBindings.has(directName))
        ) {
          out.push({
            kind: "default-expression",
            name: null,
            start: stmtSpan.start,
            end: stmtSpan.end,
            range: lineIndex.spanToRange(stmtSpan.start, stmtSpan.end),
            text: source.slice(stmtSpan.start, stmtSpan.end),
          });
        }
      }
      continue;
    }

    if (stmt.type === "TSExportAssignment") {
      const directName = getIdentifierName(stmt.expression);
      if (directName === null || !declaredNames.has(directName)) {
        out.push({
          kind: "default-expression",
          name: null,
          start: stmtSpan.start,
          end: stmtSpan.end,
          range: lineIndex.spanToRange(stmtSpan.start, stmtSpan.end),
          text: source.slice(stmtSpan.start, stmtSpan.end),
        });
      }
      continue;
    }

    const keptDeclarators = filter?.keptDeclaratorsByStmt?.get(stmtIndex);
    collectDeclarationFromNode(stmt, stmtSpan, source, lineIndex, out, keptDeclarators);
  }

  return out;
}

export function buildDeclarationsAndExports(
  programBody: readonly unknown[],
  outputSource: string,
  idPath: string,
  sourcePath: string | null,
  survivingOrigDecls: readonly RawDeclarationEntry[] | null,
): {
  readonly declarations: readonly ExtractedDeclaration[];
  readonly exports: readonly ExtractedExport[];
} {
  const rawOutputDecls = collectRawDeclarations(programBody, outputSource);
  const declarations: ExtractedDeclaration[] = [];

  let origCursor = 0;
  for (const raw of rawOutputDecls) {
    let matchedSourceRange: Range | null = null;
    if (survivingOrigDecls !== null && sourcePath !== null) {
      const direct = survivingOrigDecls[origCursor];
      if (direct !== undefined && direct.kind === raw.kind && direct.name === raw.name) {
        matchedSourceRange = direct.range;
        origCursor += 1;
      } else {
        for (let k = origCursor; k < survivingOrigDecls.length; k += 1) {
          const candidate = survivingOrigDecls[k];
          if (
            candidate !== undefined &&
            candidate.kind === raw.kind &&
            candidate.name === raw.name
          ) {
            matchedSourceRange = candidate.range;
            origCursor = k + 1;
            break;
          }
        }
      }
    }

    declarations.push({
      id: `${idPath}#L${raw.range.start.line}:${raw.range.start.column}`,
      name: raw.name,
      kind: raw.kind,
      text: raw.text,
      outputRange: raw.range,
      source:
        matchedSourceRange !== null && sourcePath !== null
          ? { path: sourcePath, range: matchedSourceRange }
          : null,
    });
  }

  const declsByName = new Map<string, ExtractedDeclaration[]>();
  const declsByStartOffset = new Map<number, ExtractedDeclaration[]>();
  for (let i = 0; i < rawOutputDecls.length; i += 1) {
    const raw = rawOutputDecls[i];
    const decl = declarations[i];
    if (raw === undefined || decl === undefined) {
      continue;
    }
    if (decl.name !== null) {
      const list = declsByName.get(decl.name);
      if (list !== undefined) {
        list.push(decl);
      } else {
        declsByName.set(decl.name, [decl]);
      }
    }
    const byStart = declsByStartOffset.get(raw.start);
    if (byStart !== undefined) {
      byStart.push(decl);
    } else {
      declsByStartOffset.set(raw.start, [decl]);
    }
  }

  const importedBindings = collectImportedBindings(programBody);
  const exportsList: ExtractedExport[] = [];

  for (const stmt of programBody) {
    if (!isAstNode(stmt)) {
      continue;
    }
    const stmtSpan = getSpan(stmt);
    if (stmtSpan === null) {
      continue;
    }

    if (stmt.type === "ExportNamedDeclaration") {
      if (isAstNode(stmt.declaration)) {
        const stmtDecls: ExtractedDeclaration[] = [];
        for (let i = 0; i < rawOutputDecls.length; i += 1) {
          const raw = rawOutputDecls[i];
          const decl = declarations[i];
          if (
            raw !== undefined &&
            decl !== undefined &&
            raw.start >= stmtSpan.start &&
            raw.end <= stmtSpan.end
          ) {
            stmtDecls.push(decl);
          }
        }
        for (const decl of stmtDecls) {
          if (decl.name !== null) {
            exportsList.push({
              kind: "local",
              exportName: decl.name,
              localName: decl.name,
              declarationId: decl.id,
            });
          }
        }
      } else if (isAstNode(stmt.source) && typeof stmt.source.value === "string") {
        const sourceSpecifier = stmt.source.value;
        const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
        for (const spec of specifiers) {
          if (!isAstNode(spec)) {
            continue;
          }
          const importedName = getExportIdentifierOrLiteral(spec.local);
          const exportName = getExportIdentifierOrLiteral(spec.exported);
          if (importedName !== null && exportName !== null) {
            exportsList.push({
              kind: "reexport",
              exportName,
              importedName,
              source: sourceSpecifier,
            });
          }
        }
      } else if (Array.isArray(stmt.specifiers)) {
        for (const spec of stmt.specifiers) {
          if (!isAstNode(spec)) {
            continue;
          }
          const localName = getIdentifierName(spec.local);
          const exportName = getExportIdentifierOrLiteral(spec.exported);
          if (localName === null || exportName === null) {
            continue;
          }
          const targets = declsByName.get(localName);
          if (targets !== undefined) {
            for (const target of targets) {
              exportsList.push({
                kind: "local",
                exportName,
                localName,
                declarationId: target.id,
              });
            }
            continue;
          }
          const imported = importedBindings.get(localName);
          if (imported !== undefined) {
            exportsList.push(makeExportFromImportedBinding(exportName, imported));
          }
        }
      }
      continue;
    }

    if (stmt.type === "ExportDefaultDeclaration") {
      const directDecl = declsByStartOffset.get(stmtSpan.start)?.[0];
      if (directDecl !== undefined) {
        exportsList.push({
          kind: "local",
          exportName: "default",
          localName: directDecl.name,
          declarationId: directDecl.id,
        });
      } else {
        const localName = getIdentifierName(stmt.declaration);
        if (localName !== null) {
          const targets = declsByName.get(localName);
          if (targets !== undefined) {
            for (const target of targets) {
              exportsList.push({
                kind: "local",
                exportName: "default",
                localName,
                declarationId: target.id,
              });
            }
          } else {
            const imported = importedBindings.get(localName);
            if (imported !== undefined) {
              exportsList.push(makeExportFromImportedBinding("default", imported));
            }
          }
        }
      }
      continue;
    }

    if (stmt.type === "ExportAllDeclaration") {
      if (isAstNode(stmt.source) && typeof stmt.source.value === "string") {
        const exportName = getExportIdentifierOrLiteral(stmt.exported);
        exportsList.push({
          kind: "star",
          exportName,
          source: stmt.source.value,
        });
      }
      continue;
    }

    if (stmt.type === "TSExportAssignment") {
      const directDecl = declsByStartOffset.get(stmtSpan.start)?.[0];
      if (directDecl !== undefined) {
        exportsList.push({
          kind: "local",
          exportName: "=",
          localName: directDecl.name,
          declarationId: directDecl.id,
        });
      } else {
        const localName = getIdentifierName(stmt.expression);
        if (localName !== null) {
          const targets = declsByName.get(localName);
          if (targets !== undefined) {
            for (const target of targets) {
              exportsList.push({
                kind: "local",
                exportName: "=",
                localName,
                declarationId: target.id,
              });
            }
          }
        }
      }
    }
  }

  return { declarations, exports: exportsList };
}
