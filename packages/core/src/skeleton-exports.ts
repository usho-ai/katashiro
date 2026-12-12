import type { Comment } from "oxc-parser";

export interface SkeletonTextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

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

function collectPatternBindingNames(pattern: unknown, names: Set<string>): void {
  if (!isAstNode(pattern)) {
    return;
  }
  switch (pattern.type) {
    case "Identifier": {
      if (typeof pattern.name === "string") {
        names.add(pattern.name);
      }
      return;
    }
    case "AssignmentPattern": {
      collectPatternBindingNames(pattern.left, names);
      return;
    }
    case "RestElement": {
      collectPatternBindingNames(pattern.argument, names);
      return;
    }
    case "ArrayPattern": {
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) {
          collectPatternBindingNames(el, names);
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
            collectPatternBindingNames(prop.argument, names);
          } else if (prop.type === "Property") {
            collectPatternBindingNames(prop.value, names);
          }
        }
      }
      return;
    }
    case "TSParameterProperty": {
      collectPatternBindingNames(pattern.parameter, names);
      return;
    }
    default:
      return;
  }
}

function addTypeParametersToScope(
  typeParameters: unknown,
  outerShadowed: ReadonlySet<string>,
  refs: Set<string>,
): Set<string> {
  const nextShadowed = new Set(outerShadowed);
  if (!isAstNode(typeParameters) || !Array.isArray(typeParameters.params)) {
    return nextShadowed;
  }
  for (const param of typeParameters.params) {
    if (!isAstNode(param) || param.type !== "TSTypeParameter") {
      continue;
    }
    const name = getIdentifierName(param.name);
    if (name !== null) {
      nextShadowed.add(name);
    }
  }
  for (const param of typeParameters.params) {
    if (!isAstNode(param) || param.type !== "TSTypeParameter") {
      continue;
    }
    collectReferencedIdentifiers(param.constraint, nextShadowed, refs);
    collectReferencedIdentifiers(param.default, nextShadowed, refs);
  }
  return nextShadowed;
}

function collectInferTypeParamNames(node: unknown, names: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectInferTypeParamNames(item, names);
    }
    return;
  }
  if (!isAstNode(node)) {
    return;
  }
  if (node.type === "TSInferType" && isAstNode(node.typeParameter)) {
    const name = getIdentifierName(node.typeParameter.name);
    if (name !== null) {
      names.add(name);
    }
  }
  for (const value of Object.values(node)) {
    if (typeof value === "object" && value !== null) {
      collectInferTypeParamNames(value, names);
    }
  }
}

function collectPatternReferences(
  pattern: unknown,
  shadowed: ReadonlySet<string>,
  refs: Set<string>,
): void {
  if (!isAstNode(pattern)) {
    return;
  }
  collectReferencedIdentifiers(pattern.decorators, shadowed, refs);
  switch (pattern.type) {
    case "Identifier": {
      collectReferencedIdentifiers(pattern.typeAnnotation, shadowed, refs);
      return;
    }
    case "AssignmentPattern": {
      collectPatternReferences(pattern.left, shadowed, refs);
      collectReferencedIdentifiers(pattern.right, shadowed, refs);
      collectReferencedIdentifiers(pattern.typeAnnotation, shadowed, refs);
      return;
    }
    case "RestElement": {
      collectPatternReferences(pattern.argument, shadowed, refs);
      collectReferencedIdentifiers(pattern.typeAnnotation, shadowed, refs);
      return;
    }
    case "ArrayPattern": {
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) {
          collectPatternReferences(el, shadowed, refs);
        }
      }
      collectReferencedIdentifiers(pattern.typeAnnotation, shadowed, refs);
      return;
    }
    case "ObjectPattern": {
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAstNode(prop)) {
            continue;
          }
          if (prop.type === "RestElement") {
            collectPatternReferences(prop, shadowed, refs);
          } else if (prop.type === "Property") {
            if (prop.computed === true) {
              collectReferencedIdentifiers(prop.key, shadowed, refs);
            }
            collectPatternReferences(prop.value, shadowed, refs);
          }
        }
      }
      collectReferencedIdentifiers(pattern.typeAnnotation, shadowed, refs);
      return;
    }
    case "TSParameterProperty": {
      collectPatternReferences(pattern.parameter, shadowed, refs);
      return;
    }
    default: {
      collectReferencedIdentifiers(pattern, shadowed, refs);
    }
  }
}

function collectFunctionLikeReferences(
  node: AstNode,
  outerShadowed: ReadonlySet<string>,
  refs: Set<string>,
): void {
  collectReferencedIdentifiers(node.decorators, outerShadowed, refs);
  const fnShadowed = addTypeParametersToScope(node.typeParameters, outerShadowed, refs);
  const selfName = getIdentifierName(node.id);
  if (selfName !== null) {
    fnShadowed.add(selfName);
  }

  const params = Array.isArray(node.params) ? node.params : [];
  for (const param of params) {
    collectPatternReferences(param, fnShadowed, refs);
    collectPatternBindingNames(param, fnShadowed);
  }
  collectReferencedIdentifiers(node.returnType, fnShadowed, refs);
}

function collectDirectBlockDeclaredNames(stmts: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const rawStmt of stmts) {
    if (!isAstNode(rawStmt)) {
      continue;
    }
    const stmt =
      rawStmt.type === "ExportNamedDeclaration" && isAstNode(rawStmt.declaration)
        ? rawStmt.declaration
        : rawStmt;
    switch (stmt.type) {
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
      case "TSEnumDeclaration":
      case "TSDeclareFunction": {
        const name = getIdentifierName(stmt.id);
        if (name !== null) {
          names.add(name);
        }
        break;
      }
      case "TSModuleDeclaration": {
        const name = getIdentifierName(stmt.id);
        if (name !== null) {
          names.add(name);
        }
        break;
      }
      case "VariableDeclaration": {
        if (Array.isArray(stmt.declarations)) {
          for (const decl of stmt.declarations) {
            if (isAstNode(decl)) {
              collectPatternBindingNames(decl.id, names);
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

function collectJsxNameReference(
  node: unknown,
  shadowed: ReadonlySet<string>,
  refs: Set<string>,
): void {
  if (!isAstNode(node)) {
    return;
  }
  if (node.type === "JSXIdentifier" && typeof node.name === "string") {
    const first = node.name[0];
    if (
      first !== undefined &&
      (first === "_" || first === "$" || (first >= "A" && first <= "Z")) &&
      !shadowed.has(node.name)
    ) {
      refs.add(node.name);
    }
    return;
  }
  if (node.type === "JSXMemberExpression") {
    collectJsxNameReference(node.object, shadowed, refs);
  }
}

function collectReferencedIdentifiers(
  node: unknown,
  shadowed: ReadonlySet<string>,
  refs: Set<string>,
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectReferencedIdentifiers(item, shadowed, refs);
    }
    return;
  }
  if (!isAstNode(node)) {
    return;
  }

  switch (node.type) {
    case "StaticBlock":
    case "MetaProperty":
    case "PrivateIdentifier":
    case "JSXClosingElement":
      return;

    case "Identifier": {
      if (typeof node.name === "string" && !shadowed.has(node.name)) {
        refs.add(node.name);
      }
      return;
    }

    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "TSDeclareFunction":
    case "TSFunctionType":
    case "TSConstructorType":
    case "TSCallSignatureDeclaration":
    case "TSConstructSignatureDeclaration": {
      collectFunctionLikeReferences(node, shadowed, refs);
      return;
    }

    case "TSTypeAliasDeclaration": {
      const nextShadowed = addTypeParametersToScope(node.typeParameters, shadowed, refs);
      collectReferencedIdentifiers(node.typeAnnotation, nextShadowed, refs);
      return;
    }

    case "TSInterfaceDeclaration": {
      const nextShadowed = addTypeParametersToScope(node.typeParameters, shadowed, refs);
      collectReferencedIdentifiers(node.extends, nextShadowed, refs);
      collectReferencedIdentifiers(node.body, nextShadowed, refs);
      return;
    }

    case "ClassDeclaration":
    case "ClassExpression": {
      collectReferencedIdentifiers(node.decorators, shadowed, refs);
      const nextShadowed = addTypeParametersToScope(node.typeParameters, shadowed, refs);
      const selfName = getIdentifierName(node.id);
      if (selfName !== null) {
        nextShadowed.add(selfName);
      }
      collectReferencedIdentifiers(node.superClass, nextShadowed, refs);
      collectReferencedIdentifiers(node.superTypeArguments, nextShadowed, refs);
      collectReferencedIdentifiers(node.implements, nextShadowed, refs);
      collectReferencedIdentifiers(node.body, nextShadowed, refs);
      return;
    }

    case "TSEnumDeclaration": {
      collectReferencedIdentifiers(node.body, shadowed, refs);
      return;
    }

    case "TSEnumMember": {
      if (node.computed === true) {
        collectReferencedIdentifiers(node.id, shadowed, refs);
      }
      collectReferencedIdentifiers(node.initializer, shadowed, refs);
      return;
    }

    case "TSModuleDeclaration": {
      collectReferencedIdentifiers(node.body, shadowed, refs);
      return;
    }

    case "TSModuleBlock": {
      const stmts = Array.isArray(node.body) ? node.body : [];
      const blockShadowed = new Set(shadowed);
      for (const name of collectDirectBlockDeclaredNames(stmts)) {
        blockShadowed.add(name);
      }
      collectReferencedIdentifiers(stmts, blockShadowed, refs);
      return;
    }

    case "VariableDeclarator": {
      collectPatternReferences(node.id, shadowed, refs);
      collectReferencedIdentifiers(node.init, shadowed, refs);
      return;
    }

    case "MemberExpression": {
      collectReferencedIdentifiers(node.object, shadowed, refs);
      if (node.computed === true) {
        collectReferencedIdentifiers(node.property, shadowed, refs);
      }
      return;
    }

    case "TSQualifiedName": {
      collectReferencedIdentifiers(node.left, shadowed, refs);
      return;
    }

    case "Property": {
      if (node.computed === true) {
        collectReferencedIdentifiers(node.key, shadowed, refs);
      }
      collectReferencedIdentifiers(node.value, shadowed, refs);
      return;
    }

    case "MethodDefinition":
    case "PropertyDefinition":
    case "AccessorProperty":
    case "TSAbstractMethodDefinition":
    case "TSAbstractPropertyDefinition":
    case "TSPropertySignature": {
      collectReferencedIdentifiers(node.decorators, shadowed, refs);
      if (node.computed === true) {
        collectReferencedIdentifiers(node.key, shadowed, refs);
      }
      collectReferencedIdentifiers(node.typeAnnotation, shadowed, refs);
      collectReferencedIdentifiers(node.value, shadowed, refs);
      return;
    }

    case "TSMethodSignature": {
      if (node.computed === true) {
        collectReferencedIdentifiers(node.key, shadowed, refs);
      }
      collectFunctionLikeReferences(node, shadowed, refs);
      return;
    }

    case "TSIndexSignature": {
      const params = Array.isArray(node.parameters) ? node.parameters : [];
      for (const param of params) {
        collectPatternReferences(param, shadowed, refs);
      }
      collectReferencedIdentifiers(node.typeAnnotation, shadowed, refs);
      return;
    }

    case "TSMappedType": {
      collectReferencedIdentifiers(node.constraint, shadowed, refs);
      const nextShadowed = new Set(shadowed);
      const keyName = getIdentifierName(node.key);
      if (keyName !== null) {
        nextShadowed.add(keyName);
      }
      if (isAstNode(node.typeParameter)) {
        collectReferencedIdentifiers(node.typeParameter.constraint, shadowed, refs);
        const tpName = getIdentifierName(node.typeParameter.name);
        if (tpName !== null) {
          nextShadowed.add(tpName);
        }
      }
      collectReferencedIdentifiers(node.nameType, nextShadowed, refs);
      collectReferencedIdentifiers(node.typeAnnotation, nextShadowed, refs);
      return;
    }

    case "TSConditionalType": {
      collectReferencedIdentifiers(node.checkType, shadowed, refs);
      const inferNames = new Set<string>();
      collectInferTypeParamNames(node.extendsType, inferNames);
      collectReferencedIdentifiers(node.extendsType, shadowed, refs);
      const trueShadowed = new Set(shadowed);
      for (const name of inferNames) {
        trueShadowed.add(name);
      }
      collectReferencedIdentifiers(node.trueType, trueShadowed, refs);
      collectReferencedIdentifiers(node.falseType, shadowed, refs);
      return;
    }

    case "TSInferType": {
      if (isAstNode(node.typeParameter)) {
        collectReferencedIdentifiers(node.typeParameter.constraint, shadowed, refs);
      }
      return;
    }

    case "TSNamedTupleMember": {
      collectReferencedIdentifiers(node.elementType, shadowed, refs);
      return;
    }

    case "TSTypePredicate": {
      collectReferencedIdentifiers(node.typeAnnotation, shadowed, refs);
      return;
    }

    case "JSXOpeningElement": {
      collectJsxNameReference(node.name, shadowed, refs);
      collectReferencedIdentifiers(node.typeArguments, shadowed, refs);
      collectReferencedIdentifiers(node.attributes, shadowed, refs);
      return;
    }

    case "JSXAttribute": {
      collectReferencedIdentifiers(node.value, shadowed, refs);
      return;
    }

    case "ExportNamedDeclaration": {
      if (node.declaration !== null && node.declaration !== undefined) {
        collectReferencedIdentifiers(node.declaration, shadowed, refs);
      } else if (node.source === null && Array.isArray(node.specifiers)) {
        for (const spec of node.specifiers) {
          if (isAstNode(spec)) {
            const localName = getIdentifierName(spec.local);
            if (localName !== null && !shadowed.has(localName)) {
              refs.add(localName);
            }
          }
        }
      }
      return;
    }

    case "ExportDefaultDeclaration": {
      collectReferencedIdentifiers(node.declaration, shadowed, refs);
      return;
    }

    case "TSExportAssignment": {
      collectReferencedIdentifiers(node.expression, shadowed, refs);
      return;
    }

    case "TSImportEqualsDeclaration": {
      if (
        isAstNode(node.moduleReference) &&
        node.moduleReference.type !== "TSExternalModuleReference"
      ) {
        collectReferencedIdentifiers(node.moduleReference, shadowed, refs);
      }
      return;
    }

    default: {
      for (const value of Object.values(node)) {
        if (typeof value === "object" && value !== null) {
          collectReferencedIdentifiers(value, shadowed, refs);
        }
      }
    }
  }
}

interface DependencyUnit {
  readonly id: number;
  readonly stmtIndex: number;
  readonly declaratorIndex: number | null;
  readonly isExportRoot: boolean;
  readonly bindings: readonly string[];
  readonly references: readonly string[];
}

function isAmbientAugmentation(stmt: AstNode): boolean {
  if (stmt.type !== "TSModuleDeclaration") {
    return false;
  }
  if (stmt.global === true) {
    return true;
  }
  return stmt.declare === true && isAstNode(stmt.id) && stmt.id.type === "Literal";
}

function isExportRootStatement(stmt: AstNode): boolean {
  switch (stmt.type) {
    case "ExportNamedDeclaration": {
      if (stmt.declaration !== null && stmt.declaration !== undefined) {
        return true;
      }
      if (stmt.source !== null && stmt.source !== undefined) {
        return true;
      }
      return Array.isArray(stmt.specifiers) && stmt.specifiers.length > 0;
    }
    case "ExportDefaultDeclaration":
    case "ExportAllDeclaration":
    case "TSExportAssignment":
    case "TSNamespaceExportDeclaration":
      return true;
    default:
      return isAmbientAugmentation(stmt);
  }
}

function findAttachedLeadingComment(
  stmtStart: number,
  prevStmtEnd: number,
  comments: readonly Comment[],
  source: string,
): Comment | null {
  let leading: Comment | null = null;
  for (const comment of comments) {
    if (comment.end <= stmtStart) {
      if (comment.start >= prevStmtEnd) {
        leading = comment;
      }
    } else {
      break;
    }
  }
  if (leading === null) {
    return null;
  }
  const between = source.slice(leading.end, stmtStart);
  if (between.trim().length === 0 && !between.includes("\n\n")) {
    return leading;
  }
  return null;
}

function buildTrimmedImport(
  stmt: AstNode,
  usedNames: ReadonlySet<string>,
  source: string,
): string | null {
  const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
  if (specifiers.length === 0) {
    return null;
  }

  let defaultPart: string | null = null;
  let namespacePart: string | null = null;
  const namedParts: string[] = [];
  let keptCount = 0;

  for (const spec of specifiers) {
    if (!isAstNode(spec)) {
      continue;
    }
    const localName = getIdentifierName(spec.local);
    if (localName === null || !usedNames.has(localName)) {
      continue;
    }
    const span = getSpan(spec);
    if (span === null) {
      continue;
    }
    const slice = source.slice(span.start, span.end);
    keptCount += 1;
    if (spec.type === "ImportDefaultSpecifier") {
      defaultPart = slice;
    } else if (spec.type === "ImportNamespaceSpecifier") {
      namespacePart = slice;
    } else if (spec.type === "ImportSpecifier") {
      namedParts.push(slice);
    }
  }

  if (keptCount === 0 || keptCount === specifiers.length) {
    return null;
  }

  const parts: string[] = [];
  if (defaultPart !== null) {
    parts.push(defaultPart);
  }
  if (namespacePart !== null) {
    parts.push(namespacePart);
  }
  if (namedParts.length > 0) {
    parts.push(`{ ${namedParts.join(", ")} }`);
  }

  const stmtSpan = getSpan(stmt);
  const sourceSpan = isAstNode(stmt.source) ? getSpan(stmt.source) : null;
  if (stmtSpan === null || sourceSpan === null) {
    return null;
  }

  const importKindPrefix = stmt.importKind === "type" ? "import type " : "import ";
  const phasePrefix =
    typeof stmt.phase === "string" && stmt.phase.length > 0 ? `${stmt.phase} ` : "";
  const tail = source.slice(sourceSpan.start, stmtSpan.end);
  return `${importKindPrefix}${phasePrefix}${parts.join(", ")} from ${tail}`;
}

export interface ExportsOnlyResult {
  readonly hasExports: boolean;
  readonly edits: readonly SkeletonTextEdit[];
}

export function collectExportsOnlyEdits(
  programBody: readonly unknown[],
  comments: readonly Comment[],
  source: string,
  strippedInternalIndices: ReadonlySet<number>,
  expandSpanToFullLineIfAlone: (source: string, start: number, end: number) => SkeletonTextEdit,
): ExportsOnlyResult {
  const units: DependencyUnit[] = [];
  const unitsByBinding = new Map<string, DependencyUnit[]>();
  const emptyShadowed = new Set<string>();

  const registerUnit = (unit: DependencyUnit): void => {
    units.push(unit);
    for (const name of unit.bindings) {
      const list = unitsByBinding.get(name);
      if (list !== undefined) {
        list.push(unit);
      } else {
        unitsByBinding.set(name, [unit]);
      }
    }
  };

  for (let stmtIndex = 0; stmtIndex < programBody.length; stmtIndex += 1) {
    if (strippedInternalIndices.has(stmtIndex)) {
      continue;
    }
    const stmt = programBody[stmtIndex];
    if (!isAstNode(stmt)) {
      continue;
    }

    if (stmt.type === "ImportDeclaration") {
      continue;
    }

    if (isExportRootStatement(stmt)) {
      const refs = new Set<string>();
      collectReferencedIdentifiers(stmt, emptyShadowed, refs);
      const bindings = new Set<string>();
      if (stmt.type === "ExportNamedDeclaration" && isAstNode(stmt.declaration)) {
        for (const name of collectDirectBlockDeclaredNames([stmt.declaration])) {
          bindings.add(name);
        }
      }
      registerUnit({
        id: units.length,
        stmtIndex,
        declaratorIndex: null,
        isExportRoot: true,
        bindings: [...bindings],
        references: [...refs],
      });
      continue;
    }

    if (stmt.type === "VariableDeclaration" && Array.isArray(stmt.declarations)) {
      for (let declIndex = 0; declIndex < stmt.declarations.length; declIndex += 1) {
        const decl = stmt.declarations[declIndex];
        if (!isAstNode(decl)) {
          continue;
        }
        const bindings = new Set<string>();
        collectPatternBindingNames(decl.id, bindings);
        const refs = new Set<string>();
        collectReferencedIdentifiers(decl, emptyShadowed, refs);
        registerUnit({
          id: units.length,
          stmtIndex,
          declaratorIndex: declIndex,
          isExportRoot: false,
          bindings: [...bindings],
          references: [...refs],
        });
      }
      continue;
    }

    if (stmt.type === "TSImportEqualsDeclaration") {
      const name = getIdentifierName(stmt.id);
      if (name !== null) {
        const refs = new Set<string>();
        collectReferencedIdentifiers(stmt, emptyShadowed, refs);
        registerUnit({
          id: units.length,
          stmtIndex,
          declaratorIndex: null,
          isExportRoot: false,
          bindings: [name],
          references: [...refs],
        });
      }
      continue;
    }

    const declaredNames = collectDirectBlockDeclaredNames([stmt]);
    if (declaredNames.size > 0) {
      const refs = new Set<string>();
      collectReferencedIdentifiers(stmt, emptyShadowed, refs);
      registerUnit({
        id: units.length,
        stmtIndex,
        declaratorIndex: null,
        isExportRoot: false,
        bindings: [...declaredNames],
        references: [...refs],
      });
    }
  }

  const rootUnits = units.filter((unit) => unit.isExportRoot);
  if (rootUnits.length === 0) {
    return { hasExports: false, edits: [] };
  }

  const markedUnitIds = new Set<number>();
  const usedNames = new Set<string>();
  const queue: DependencyUnit[] = [];

  for (const root of rootUnits) {
    markedUnitIds.add(root.id);
    queue.push(root);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    for (const refName of current.references) {
      usedNames.add(refName);
      const targets = unitsByBinding.get(refName);
      if (targets === undefined) {
        continue;
      }
      for (const target of targets) {
        if (!markedUnitIds.has(target.id)) {
          markedUnitIds.add(target.id);
          queue.push(target);
        }
      }
    }
  }

  const keptStmtIndices = new Set<number>();
  const keptDeclaratorsByStmt = new Map<number, Set<number>>();
  for (const unit of units) {
    if (!markedUnitIds.has(unit.id)) {
      continue;
    }
    keptStmtIndices.add(unit.stmtIndex);
    if (unit.declaratorIndex !== null) {
      let set = keptDeclaratorsByStmt.get(unit.stmtIndex);
      if (set === undefined) {
        set = new Set<number>();
        keptDeclaratorsByStmt.set(unit.stmtIndex, set);
      }
      set.add(unit.declaratorIndex);
    }
  }

  const edits: SkeletonTextEdit[] = [];
  let prevStmtEnd = 0;

  for (let stmtIndex = 0; stmtIndex < programBody.length; stmtIndex += 1) {
    const stmt = programBody[stmtIndex];
    if (!isAstNode(stmt)) {
      continue;
    }
    const span = getSpan(stmt);
    if (span === null) {
      continue;
    }

    if (strippedInternalIndices.has(stmtIndex)) {
      prevStmtEnd = span.end;
      continue;
    }

    if (stmt.type === "ImportDeclaration") {
      const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
      const keptCount = specifiers.filter((spec) => {
        if (!isAstNode(spec)) {
          return false;
        }
        const localName = getIdentifierName(spec.local);
        return localName !== null && usedNames.has(localName);
      }).length;

      if (keptCount === 0) {
        const leading = findAttachedLeadingComment(span.start, prevStmtEnd, comments, source);
        const removeStart = leading !== null ? leading.start : span.start;
        edits.push(expandSpanToFullLineIfAlone(source, removeStart, span.end));
      } else if (keptCount < specifiers.length) {
        const replacement = buildTrimmedImport(stmt, usedNames, source);
        if (replacement !== null) {
          edits.push({ start: span.start, end: span.end, replacement });
        }
      }
      prevStmtEnd = span.end;
      continue;
    }

    if (!keptStmtIndices.has(stmtIndex)) {
      const leading = findAttachedLeadingComment(span.start, prevStmtEnd, comments, source);
      const removeStart = leading !== null ? leading.start : span.start;
      edits.push(expandSpanToFullLineIfAlone(source, removeStart, span.end));
      prevStmtEnd = span.end;
      continue;
    }

    if (stmt.type === "VariableDeclaration" && Array.isArray(stmt.declarations)) {
      const declarations = stmt.declarations;
      const keptDeclarators = keptDeclaratorsByStmt.get(stmtIndex);
      const total = declarations.length;
      if (keptDeclarators !== undefined && keptDeclarators.size < total) {
        const keptIndices = [...keptDeclarators].sort((a, b) => a - b);
        const firstKept = keptIndices[0];
        const lastKept = keptIndices[keptIndices.length - 1];
        const getDeclSpan = (index: number) => {
          const decl = declarations[index];
          return isAstNode(decl) ? getSpan(decl) : null;
        };

        if (firstKept !== undefined && firstKept > 0) {
          const firstSpan = getDeclSpan(0);
          const firstKeptSpan = getDeclSpan(firstKept);
          if (firstSpan !== null && firstKeptSpan !== null) {
            edits.push({ start: firstSpan.start, end: firstKeptSpan.start, replacement: "" });
          }
        }

        for (let k = 0; k < keptIndices.length - 1; k += 1) {
          const prevIdx = keptIndices[k];
          const nextIdx = keptIndices[k + 1];
          if (prevIdx !== undefined && nextIdx !== undefined && nextIdx > prevIdx + 1) {
            const prevSpan = getDeclSpan(prevIdx);
            const dropEndSpan = getDeclSpan(nextIdx - 1);
            if (prevSpan !== null && dropEndSpan !== null) {
              edits.push({ start: prevSpan.end, end: dropEndSpan.end, replacement: "" });
            }
          }
        }

        if (lastKept !== undefined && lastKept < total - 1) {
          const lastKeptSpan = getDeclSpan(lastKept);
          const lastSpan = getDeclSpan(total - 1);
          if (lastKeptSpan !== null && lastSpan !== null) {
            edits.push({ start: lastKeptSpan.end, end: lastSpan.end, replacement: "" });
          }
        }
      }
    }

    prevStmtEnd = span.end;
  }

  return { hasExports: true, edits };
}
