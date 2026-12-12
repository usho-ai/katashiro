import type { Comment } from "oxc-parser";

export interface SkeletonTextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

type AstNode = Record<string, unknown>;
type RefNamespace = "value" | "type";

interface ShadowScope {
  readonly values: ReadonlySet<string>;
  readonly types: ReadonlySet<string>;
}

interface RefBuckets {
  readonly values: Set<string>;
  readonly types: Set<string>;
}

interface BindingBuckets {
  readonly values: Set<string>;
  readonly types: Set<string>;
}

const EMPTY_SCOPE: ShadowScope = {
  values: new Set(),
  types: new Set(),
};

function createRefBuckets(): RefBuckets {
  return { values: new Set(), types: new Set() };
}

function createBindingBuckets(): BindingBuckets {
  return { values: new Set(), types: new Set() };
}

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

function withShadowedTypes(scope: ShadowScope, names: Iterable<string>): ShadowScope {
  const types = new Set(scope.types);
  for (const name of names) {
    types.add(name);
  }
  return { values: scope.values, types };
}

function withShadowedValues(scope: ShadowScope, names: Iterable<string>): ShadowScope {
  const values = new Set(scope.values);
  for (const name of names) {
    values.add(name);
  }
  return { values, types: scope.types };
}

function addTypeParametersToScope(
  typeParameters: unknown,
  outerScope: ShadowScope,
  refs: RefBuckets,
): ShadowScope {
  if (!isAstNode(typeParameters) || !Array.isArray(typeParameters.params)) {
    return outerScope;
  }
  const typeParamNames: string[] = [];
  for (const param of typeParameters.params) {
    if (!isAstNode(param) || param.type !== "TSTypeParameter") {
      continue;
    }
    const name = getIdentifierName(param.name);
    if (name !== null) {
      typeParamNames.push(name);
    }
  }
  const nextScope = withShadowedTypes(outerScope, typeParamNames);
  for (const param of typeParameters.params) {
    if (!isAstNode(param) || param.type !== "TSTypeParameter") {
      continue;
    }
    collectReferencedIdentifiers(param.constraint, nextScope, "type", refs);
    collectReferencedIdentifiers(param.default, nextScope, "type", refs);
  }
  return nextScope;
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

function collectPatternReferences(pattern: unknown, scope: ShadowScope, refs: RefBuckets): void {
  if (!isAstNode(pattern)) {
    return;
  }
  collectReferencedIdentifiers(pattern.decorators, scope, "value", refs);
  switch (pattern.type) {
    case "Identifier": {
      collectReferencedIdentifiers(pattern.typeAnnotation, scope, "type", refs);
      return;
    }
    case "AssignmentPattern": {
      collectPatternReferences(pattern.left, scope, refs);
      collectReferencedIdentifiers(pattern.right, scope, "value", refs);
      collectReferencedIdentifiers(pattern.typeAnnotation, scope, "type", refs);
      return;
    }
    case "RestElement": {
      collectPatternReferences(pattern.argument, scope, refs);
      collectReferencedIdentifiers(pattern.typeAnnotation, scope, "type", refs);
      return;
    }
    case "ArrayPattern": {
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) {
          collectPatternReferences(el, scope, refs);
        }
      }
      collectReferencedIdentifiers(pattern.typeAnnotation, scope, "type", refs);
      return;
    }
    case "ObjectPattern": {
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAstNode(prop)) {
            continue;
          }
          if (prop.type === "RestElement") {
            collectPatternReferences(prop, scope, refs);
          } else if (prop.type === "Property") {
            if (prop.computed === true) {
              collectReferencedIdentifiers(prop.key, scope, "value", refs);
            }
            collectPatternReferences(prop.value, scope, refs);
          }
        }
      }
      collectReferencedIdentifiers(pattern.typeAnnotation, scope, "type", refs);
      return;
    }
    case "TSParameterProperty": {
      collectPatternReferences(pattern.parameter, scope, refs);
      return;
    }
    default: {
      collectReferencedIdentifiers(pattern, scope, "value", refs);
    }
  }
}

function collectFunctionLikeReferences(
  node: AstNode,
  outerScope: ShadowScope,
  refs: RefBuckets,
): void {
  collectReferencedIdentifiers(node.decorators, outerScope, "value", refs);
  let fnScope = addTypeParametersToScope(node.typeParameters, outerScope, refs);
  const selfName = getIdentifierName(node.id);
  if (selfName !== null) {
    fnScope = withShadowedValues(fnScope, [selfName]);
  }

  const params = Array.isArray(node.params) ? node.params : [];
  for (const param of params) {
    collectPatternReferences(param, fnScope, refs);
    const paramNames = new Set<string>();
    collectPatternBindingNames(param, paramNames);
    if (paramNames.size > 0) {
      fnScope = withShadowedValues(fnScope, paramNames);
    }
  }
  collectReferencedIdentifiers(node.returnType, fnScope, "type", refs);
}

function collectDirectBlockDeclarations(stmts: readonly unknown[]): BindingBuckets {
  const buckets = createBindingBuckets();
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
      case "TSDeclareFunction": {
        const name = getIdentifierName(stmt.id);
        if (name !== null) {
          buckets.values.add(name);
        }
        break;
      }
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration": {
        const name = getIdentifierName(stmt.id);
        if (name !== null) {
          buckets.types.add(name);
        }
        break;
      }
      case "ClassDeclaration":
      case "TSEnumDeclaration":
      case "TSModuleDeclaration": {
        const name = getIdentifierName(stmt.id);
        if (name !== null) {
          buckets.values.add(name);
          buckets.types.add(name);
        }
        break;
      }
      case "VariableDeclaration": {
        if (Array.isArray(stmt.declarations)) {
          for (const decl of stmt.declarations) {
            if (isAstNode(decl)) {
              collectPatternBindingNames(decl.id, buckets.values);
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return buckets;
}

function collectJsxMemberRootReference(node: unknown, scope: ShadowScope, refs: RefBuckets): void {
  if (!isAstNode(node)) {
    return;
  }
  if (node.type === "JSXIdentifier" && typeof node.name === "string") {
    if (!scope.values.has(node.name)) {
      refs.values.add(node.name);
    }
    return;
  }
  if (node.type === "JSXMemberExpression") {
    collectJsxMemberRootReference(node.object, scope, refs);
  }
}

function collectJsxNameReference(node: unknown, scope: ShadowScope, refs: RefBuckets): void {
  if (!isAstNode(node)) {
    return;
  }
  if (node.type === "JSXIdentifier" && typeof node.name === "string") {
    const first = node.name[0];
    if (
      first !== undefined &&
      (first === "_" || first === "$" || (first >= "A" && first <= "Z")) &&
      !scope.values.has(node.name)
    ) {
      refs.values.add(node.name);
    }
    return;
  }
  if (node.type === "JSXMemberExpression") {
    collectJsxMemberRootReference(node.object, scope, refs);
  }
}

function collectReferencedIdentifiers(
  node: unknown,
  scope: ShadowScope,
  ns: RefNamespace,
  refs: RefBuckets,
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectReferencedIdentifiers(item, scope, ns, refs);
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
      if (typeof node.name === "string") {
        if (ns === "type") {
          if (!scope.types.has(node.name)) {
            refs.types.add(node.name);
          }
        } else if (!scope.values.has(node.name)) {
          refs.values.add(node.name);
        }
      }
      return;
    }

    case "TSTypeAnnotation": {
      collectReferencedIdentifiers(node.typeAnnotation, scope, "type", refs);
      return;
    }

    case "TSTypeParameterInstantiation": {
      collectReferencedIdentifiers(node.params, scope, "type", refs);
      return;
    }

    case "TSTypeReference": {
      collectReferencedIdentifiers(node.typeName, scope, "type", refs);
      collectReferencedIdentifiers(node.typeArguments, scope, "type", refs);
      return;
    }

    case "TSTypeQuery": {
      collectReferencedIdentifiers(node.exprName, scope, "value", refs);
      collectReferencedIdentifiers(node.typeArguments, scope, "type", refs);
      return;
    }

    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion": {
      collectReferencedIdentifiers(node.expression, scope, "value", refs);
      collectReferencedIdentifiers(node.typeAnnotation, scope, "type", refs);
      return;
    }

    case "TSClassImplements":
    case "TSInterfaceHeritage": {
      collectReferencedIdentifiers(node.expression, scope, "type", refs);
      collectReferencedIdentifiers(node.typeArguments, scope, "type", refs);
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
      collectFunctionLikeReferences(node, scope, refs);
      return;
    }

    case "TSTypeAliasDeclaration": {
      const nextScope = addTypeParametersToScope(node.typeParameters, scope, refs);
      collectReferencedIdentifiers(node.typeAnnotation, nextScope, "type", refs);
      return;
    }

    case "TSInterfaceDeclaration": {
      const nextScope = addTypeParametersToScope(node.typeParameters, scope, refs);
      collectReferencedIdentifiers(node.extends, nextScope, "type", refs);
      collectReferencedIdentifiers(node.body, nextScope, "type", refs);
      return;
    }

    case "ClassDeclaration":
    case "ClassExpression": {
      collectReferencedIdentifiers(node.decorators, scope, "value", refs);
      let nextScope = addTypeParametersToScope(node.typeParameters, scope, refs);
      const selfName = getIdentifierName(node.id);
      if (selfName !== null) {
        nextScope = {
          values: new Set([...nextScope.values, selfName]),
          types: new Set([...nextScope.types, selfName]),
        };
      }
      collectReferencedIdentifiers(node.superClass, nextScope, "value", refs);
      collectReferencedIdentifiers(node.superTypeArguments, nextScope, "type", refs);
      collectReferencedIdentifiers(node.implements, nextScope, "type", refs);
      collectReferencedIdentifiers(node.body, nextScope, "value", refs);
      return;
    }

    case "TSEnumDeclaration": {
      collectReferencedIdentifiers(node.body, scope, "value", refs);
      return;
    }

    case "TSEnumMember": {
      if (node.computed === true) {
        collectReferencedIdentifiers(node.id, scope, "value", refs);
      }
      collectReferencedIdentifiers(node.initializer, scope, "value", refs);
      return;
    }

    case "TSModuleDeclaration": {
      collectReferencedIdentifiers(node.body, scope, "value", refs);
      return;
    }

    case "TSModuleBlock": {
      const stmts = Array.isArray(node.body) ? node.body : [];
      const localDecls = collectDirectBlockDeclarations(stmts);
      const blockScope: ShadowScope = {
        values: new Set([...scope.values, ...localDecls.values]),
        types: new Set([...scope.types, ...localDecls.types]),
      };
      collectReferencedIdentifiers(stmts, blockScope, "value", refs);
      return;
    }

    case "VariableDeclarator": {
      collectPatternReferences(node.id, scope, refs);
      collectReferencedIdentifiers(node.init, scope, "value", refs);
      return;
    }

    case "MemberExpression": {
      collectReferencedIdentifiers(node.object, scope, "value", refs);
      if (node.computed === true) {
        collectReferencedIdentifiers(node.property, scope, "value", refs);
      }
      return;
    }

    case "TSQualifiedName": {
      collectReferencedIdentifiers(node.left, scope, ns, refs);
      return;
    }

    case "Property": {
      if (node.computed === true) {
        collectReferencedIdentifiers(node.key, scope, "value", refs);
      }
      collectReferencedIdentifiers(node.value, scope, "value", refs);
      return;
    }

    case "MethodDefinition":
    case "PropertyDefinition":
    case "AccessorProperty":
    case "TSAbstractMethodDefinition":
    case "TSAbstractPropertyDefinition": {
      collectReferencedIdentifiers(node.decorators, scope, "value", refs);
      if (node.computed === true) {
        collectReferencedIdentifiers(node.key, scope, "value", refs);
      }
      collectReferencedIdentifiers(node.typeAnnotation, scope, "type", refs);
      collectReferencedIdentifiers(node.value, scope, "value", refs);
      return;
    }

    case "TSPropertySignature": {
      if (node.computed === true) {
        collectReferencedIdentifiers(node.key, scope, "value", refs);
      }
      collectReferencedIdentifiers(node.typeAnnotation, scope, "type", refs);
      return;
    }

    case "TSMethodSignature": {
      if (node.computed === true) {
        collectReferencedIdentifiers(node.key, scope, "value", refs);
      }
      collectFunctionLikeReferences(node, scope, refs);
      return;
    }

    case "TSIndexSignature": {
      const params = Array.isArray(node.parameters) ? node.parameters : [];
      for (const param of params) {
        collectPatternReferences(param, scope, refs);
      }
      collectReferencedIdentifiers(node.typeAnnotation, scope, "type", refs);
      return;
    }

    case "TSMappedType": {
      collectReferencedIdentifiers(node.constraint, scope, "type", refs);
      const mappedNames: string[] = [];
      const keyName = getIdentifierName(node.key);
      if (keyName !== null) {
        mappedNames.push(keyName);
      }
      if (isAstNode(node.typeParameter)) {
        collectReferencedIdentifiers(node.typeParameter.constraint, scope, "type", refs);
        const tpName = getIdentifierName(node.typeParameter.name);
        if (tpName !== null) {
          mappedNames.push(tpName);
        }
      }
      const nextScope = withShadowedTypes(scope, mappedNames);
      collectReferencedIdentifiers(node.nameType, nextScope, "type", refs);
      collectReferencedIdentifiers(node.typeAnnotation, nextScope, "type", refs);
      return;
    }

    case "TSConditionalType": {
      collectReferencedIdentifiers(node.checkType, scope, "type", refs);
      const inferNames = new Set<string>();
      collectInferTypeParamNames(node.extendsType, inferNames);
      collectReferencedIdentifiers(node.extendsType, scope, "type", refs);
      const trueScope = withShadowedTypes(scope, inferNames);
      collectReferencedIdentifiers(node.trueType, trueScope, "type", refs);
      collectReferencedIdentifiers(node.falseType, scope, "type", refs);
      return;
    }

    case "TSInferType": {
      if (isAstNode(node.typeParameter)) {
        collectReferencedIdentifiers(node.typeParameter.constraint, scope, "type", refs);
      }
      return;
    }

    case "TSNamedTupleMember": {
      collectReferencedIdentifiers(node.elementType, scope, "type", refs);
      return;
    }

    case "TSTypePredicate": {
      collectReferencedIdentifiers(node.typeAnnotation, scope, "type", refs);
      return;
    }

    case "JSXOpeningElement": {
      collectJsxNameReference(node.name, scope, refs);
      collectReferencedIdentifiers(node.typeArguments, scope, "type", refs);
      collectReferencedIdentifiers(node.attributes, scope, "value", refs);
      return;
    }

    case "JSXAttribute": {
      collectReferencedIdentifiers(node.value, scope, "value", refs);
      return;
    }

    case "ExportNamedDeclaration": {
      if (node.declaration !== null && node.declaration !== undefined) {
        collectReferencedIdentifiers(node.declaration, scope, "value", refs);
      } else if (node.source === null && Array.isArray(node.specifiers)) {
        const isTypeOnlyExport = node.exportKind === "type";
        for (const spec of node.specifiers) {
          if (!isAstNode(spec)) {
            continue;
          }
          const localName = getIdentifierName(spec.local);
          if (localName === null) {
            continue;
          }
          if (isTypeOnlyExport || spec.exportKind === "type") {
            if (!scope.types.has(localName)) {
              refs.types.add(localName);
            }
          } else {
            if (!scope.values.has(localName)) {
              refs.values.add(localName);
            }
            if (!scope.types.has(localName)) {
              refs.types.add(localName);
            }
          }
        }
      }
      return;
    }

    case "ExportDefaultDeclaration": {
      collectReferencedIdentifiers(node.declaration, scope, "value", refs);
      return;
    }

    case "TSExportAssignment": {
      collectReferencedIdentifiers(node.expression, scope, "value", refs);
      const directName = getIdentifierName(node.expression);
      if (directName !== null && !scope.types.has(directName)) {
        refs.types.add(directName);
      }
      return;
    }

    case "TSImportEqualsDeclaration": {
      if (
        isAstNode(node.moduleReference) &&
        node.moduleReference.type !== "TSExternalModuleReference"
      ) {
        collectReferencedIdentifiers(node.moduleReference, scope, "value", refs);
        collectReferencedIdentifiers(node.moduleReference, scope, "type", refs);
      }
      return;
    }

    default: {
      for (const value of Object.values(node)) {
        if (typeof value === "object" && value !== null) {
          collectReferencedIdentifiers(value, scope, ns, refs);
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
  readonly valueBindings: readonly string[];
  readonly typeBindings: readonly string[];
  readonly valueReferences: readonly string[];
  readonly typeReferences: readonly string[];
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

function isImportSpecifierUsed(
  spec: AstNode,
  isTypeOnlyImport: boolean,
  usedValues: ReadonlySet<string>,
  usedTypes: ReadonlySet<string>,
): boolean {
  const localName = getIdentifierName(spec.local);
  if (localName === null) {
    return false;
  }
  if (isTypeOnlyImport || spec.importKind === "type") {
    return usedTypes.has(localName);
  }
  return usedValues.has(localName) || usedTypes.has(localName);
}

function buildTrimmedImport(
  stmt: AstNode,
  usedValues: ReadonlySet<string>,
  usedTypes: ReadonlySet<string>,
  source: string,
): string | null {
  const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
  if (specifiers.length === 0) {
    return null;
  }

  const isTypeOnlyImport = stmt.importKind === "type";
  let defaultPart: string | null = null;
  let namespacePart: string | null = null;
  const namedParts: string[] = [];
  let keptCount = 0;

  for (const spec of specifiers) {
    if (!isAstNode(spec)) {
      continue;
    }
    if (!isImportSpecifierUsed(spec, isTypeOnlyImport, usedValues, usedTypes)) {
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

  const importKindPrefix = isTypeOnlyImport ? "import type " : "import ";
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
  const unitsByValueBinding = new Map<string, DependencyUnit[]>();
  const unitsByTypeBinding = new Map<string, DependencyUnit[]>();

  const registerInMap = (
    map: Map<string, DependencyUnit[]>,
    names: readonly string[],
    unit: DependencyUnit,
  ): void => {
    for (const name of names) {
      const list = map.get(name);
      if (list !== undefined) {
        list.push(unit);
      } else {
        map.set(name, [unit]);
      }
    }
  };

  const registerUnit = (unit: DependencyUnit): void => {
    units.push(unit);
    registerInMap(unitsByValueBinding, unit.valueBindings, unit);
    registerInMap(unitsByTypeBinding, unit.typeBindings, unit);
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
      const refs = createRefBuckets();
      collectReferencedIdentifiers(stmt, EMPTY_SCOPE, "value", refs);
      const declBindings =
        stmt.type === "ExportNamedDeclaration" && isAstNode(stmt.declaration)
          ? collectDirectBlockDeclarations([stmt.declaration])
          : createBindingBuckets();
      registerUnit({
        id: units.length,
        stmtIndex,
        declaratorIndex: null,
        isExportRoot: true,
        valueBindings: [...declBindings.values],
        typeBindings: [...declBindings.types],
        valueReferences: [...refs.values],
        typeReferences: [...refs.types],
      });
      continue;
    }

    if (stmt.type === "VariableDeclaration" && Array.isArray(stmt.declarations)) {
      for (let declIndex = 0; declIndex < stmt.declarations.length; declIndex += 1) {
        const decl = stmt.declarations[declIndex];
        if (!isAstNode(decl)) {
          continue;
        }
        const valueBindings = new Set<string>();
        collectPatternBindingNames(decl.id, valueBindings);
        const refs = createRefBuckets();
        collectReferencedIdentifiers(decl, EMPTY_SCOPE, "value", refs);
        registerUnit({
          id: units.length,
          stmtIndex,
          declaratorIndex: declIndex,
          isExportRoot: false,
          valueBindings: [...valueBindings],
          typeBindings: [],
          valueReferences: [...refs.values],
          typeReferences: [...refs.types],
        });
      }
      continue;
    }

    if (stmt.type === "TSImportEqualsDeclaration") {
      const name = getIdentifierName(stmt.id);
      if (name !== null) {
        const refs = createRefBuckets();
        collectReferencedIdentifiers(stmt, EMPTY_SCOPE, "value", refs);
        registerUnit({
          id: units.length,
          stmtIndex,
          declaratorIndex: null,
          isExportRoot: false,
          valueBindings: [name],
          typeBindings: [name],
          valueReferences: [...refs.values],
          typeReferences: [...refs.types],
        });
      }
      continue;
    }

    const declBindings = collectDirectBlockDeclarations([stmt]);
    if (declBindings.values.size > 0 || declBindings.types.size > 0) {
      const refs = createRefBuckets();
      collectReferencedIdentifiers(stmt, EMPTY_SCOPE, "value", refs);
      registerUnit({
        id: units.length,
        stmtIndex,
        declaratorIndex: null,
        isExportRoot: false,
        valueBindings: [...declBindings.values],
        typeBindings: [...declBindings.types],
        valueReferences: [...refs.values],
        typeReferences: [...refs.types],
      });
    }
  }

  const rootUnits = units.filter((unit) => unit.isExportRoot);
  if (rootUnits.length === 0) {
    return { hasExports: false, edits: [] };
  }

  const markedUnitIds = new Set<number>();
  const usedValues = new Set<string>();
  const usedTypes = new Set<string>();
  const queue: DependencyUnit[] = [];

  for (const root of rootUnits) {
    markedUnitIds.add(root.id);
    queue.push(root);
  }

  const enqueueTargets = (targets: readonly DependencyUnit[] | undefined): void => {
    if (targets === undefined) {
      return;
    }
    for (const target of targets) {
      if (!markedUnitIds.has(target.id)) {
        markedUnitIds.add(target.id);
        queue.push(target);
      }
    }
  };

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    for (const refName of current.valueReferences) {
      usedValues.add(refName);
      enqueueTargets(unitsByValueBinding.get(refName));
    }
    for (const refName of current.typeReferences) {
      usedTypes.add(refName);
      enqueueTargets(unitsByTypeBinding.get(refName));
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
      const isTypeOnlyImport = stmt.importKind === "type";
      const keptCount = specifiers.filter(
        (spec) =>
          isAstNode(spec) && isImportSpecifierUsed(spec, isTypeOnlyImport, usedValues, usedTypes),
      ).length;

      if (keptCount === 0) {
        const leading = findAttachedLeadingComment(span.start, prevStmtEnd, comments, source);
        const removeStart = leading !== null ? leading.start : span.start;
        edits.push(expandSpanToFullLineIfAlone(source, removeStart, span.end));
      } else if (keptCount < specifiers.length) {
        const replacement = buildTrimmedImport(stmt, usedValues, usedTypes, source);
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
