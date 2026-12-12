import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

import {
  transformDeclaration,
  transformDeclarationDetailed,
  transformSkeleton,
  transformSkeletonDetailed,
} from "./transform.ts";

describe("transformDeclaration", () => {
  const sample = [
    `/// <reference types="node" />`,
    `// regular line comment`,
    `/* regular block comment */`,
    `/**/`,
    `/**`,
    ` * Public JSDoc for greet.`,
    ` */`,
    `export declare function greet(name: string): string; // inline note`,
    `export declare const URL_EXAMPLE = "https://example.com//not-a-comment /* also not */";`,
    `export declare const REF_TEXT = "/// <reference types=\\"node\\" />";`,
    ``,
    ``,
    ``,
    `export {};`,
    ``,
  ].join("\n");

  it("keeps all comments except triple-slash directives when clean is true", () => {
    const out = transformDeclaration(sample, { comments: "all", clean: true });
    expect(out).not.toContain(`/// <reference types="node" />`);
    expect(out).toContain("// regular line comment");
    expect(out).toContain("/* regular block comment */");
    expect(out).toContain("Public JSDoc for greet.");
    expect(out).toContain("// inline note");
    expect(out).toContain(`"https://example.com//not-a-comment /* also not */"`);
    expect(out).toContain(`"/// <reference types=\\"node\\" />"`);
    expect(out).not.toContain("export {};");
    expect(out).not.toContain("\n\n\n");
  });

  it("keeps only JSDoc comments in jsdoc mode and strips empty /**/", () => {
    const out = transformDeclaration(sample, { comments: "jsdoc", clean: true });
    expect(out).toContain("Public JSDoc for greet.");
    expect(out).not.toContain("// regular line comment");
    expect(out).not.toContain("/* regular block comment */");
    expect(out).not.toContain("/**/");
    expect(out).not.toContain("// inline note");
    expect(out).toContain(`"https://example.com//not-a-comment /* also not */"`);
    expect(out).not.toContain("export {};");
  });

  it("removes all comments in none mode", () => {
    const out = transformDeclaration(sample, { comments: "none", clean: true });
    expect(out).not.toContain("Public JSDoc for greet.");
    expect(out).not.toContain("// regular line comment");
    expect(out).not.toContain("/* regular block comment */");
    expect(out).not.toContain("// inline note");
    expect(out).toContain("export declare function greet(name: string): string;");
    expect(out).toContain(`"https://example.com//not-a-comment /* also not */"`);
  });

  it("preserves directives and export {} when clean is false", () => {
    const outAll = transformDeclaration(sample, { comments: "all", clean: false });
    expect(outAll).toContain(`/// <reference types="node" />`);
    expect(outAll).toContain("export {};");

    const outJsdoc = transformDeclaration(sample, { comments: "jsdoc", clean: false });
    expect(outJsdoc).toContain(`/// <reference types="node" />`);
    expect(outJsdoc).toContain("export {};");
  });

  it("handles Unicode and emoji characters without corrupting offsets", () => {
    const unicodeInput = [
      `/** 日本語の説明 🚀 */`,
      `export declare const label = "こんにちは 🎉 // not a comment";`,
      `// 削除されるコメント`,
      `export declare const count: number;`,
    ].join("\n");

    const out = transformDeclaration(unicodeInput, { comments: "jsdoc", clean: true });
    expect(out).toContain("/** 日本語の説明 🚀 */");
    expect(out).toContain(`"こんにちは 🎉 // not a comment"`);
    expect(out).not.toContain("削除されるコメント");
    expect(out).toContain("export declare const count: number;");
  });

  it("inserts a space when removing an inline block comment between adjacent identifiers", () => {
    const out = transformDeclaration("export/*comment*/declare const x: number;", {
      comments: "none",
      clean: true,
    });
    expect(out).toBe("export declare const x: number;");
  });

  it("throws when declaration source has syntax errors", () => {
    expect(() =>
      transformDeclaration("export declare function broken(;", {
        comments: "jsdoc",
        clean: true,
      }),
    ).toThrow(/Failed to parse declaration\.d\.ts:/);
  });
});

describe("transformSkeleton", () => {
  it("replaces expression-bodied arrow functions with valid empty blocks across edge cases", () => {
    const cases: readonly {
      readonly name: string;
      readonly filename: string;
      readonly input: string;
      readonly expected: string;
    }[] = [
      {
        name: "simple expression body",
        filename: "simple.ts",
        input: "export const f = (x: number) => x + 1;",
        expected: "export const f = (x: number) => {};",
      },
      {
        name: "parenthesized object literal",
        filename: "paren-obj.ts",
        input: "export const f = () => ({ a: 1 });",
        expected: "export const f = () => {};",
      },
      {
        name: "double-parenthesized object literal",
        filename: "double-paren-obj.ts",
        input: "export const f = () => (({ a: 1 }));",
        expected: "export const f = () => {};",
      },
      {
        name: "async expression-bodied arrow",
        filename: "async.ts",
        input: "export const f = async () => await fetchData();",
        expected: "export const f = async () => {};",
      },
      {
        name: "TSX element expression body",
        filename: "comp.tsx",
        input: `export const Comp = () => <div className="a">hi</div>;`,
        expected: "export const Comp = () => {};",
      },
      {
        name: "as-const expression body",
        filename: "as-const.ts",
        input: "export const f = () => ({ a: 1 }) as const;",
        expected: "export const f = () => {};",
      },
      {
        name: "satisfies expression body",
        filename: "satisfies.ts",
        input: "export const f = () => ({ a: 1 }) satisfies Foo;",
        expected: "export const f = () => {};",
      },
      {
        name: "nested arrow functions",
        filename: "nested.ts",
        input: "export const f = (a: number) => (b: number) => a + b;",
        expected: "export const f = (a: number) => {};",
      },
      {
        name: "expression body with comment",
        filename: "comment.ts",
        input: "export const f = () => /* secret */ 42;",
        expected: "export const f = () =>  {};",
      },
    ];

    for (const testCase of cases) {
      const out = transformSkeleton(testCase.input, testCase.filename, {
        comments: "jsdoc",
        clean: true,
        stripInternal: false,
      });
      expect(out, testCase.name).toBe(testCase.expected);
      const reparsed = parseSync(testCase.filename, out);
      expect(reparsed.errors, `${testCase.name} should reparse cleanly`).toHaveLength(0);
    }
  });

  it("throws an error containing filename and parser message on syntax errors", () => {
    expect(() =>
      transformSkeleton("export function broken( { return 1; }", "src/broken.ts", {
        comments: "jsdoc",
        clean: true,
        stripInternal: false,
      }),
    ).toThrow(/Failed to parse src\/broken\.ts: .+/);
  });

  describe("exportsOnly", () => {
    function runExportsOnly(
      source: string,
      options: {
        readonly filename?: string;
        readonly comments?: "all" | "jsdoc" | "none";
        readonly stripInternal?: boolean;
      } = {},
    ): string {
      const filename = options.filename ?? "sample.ts";
      const out = transformSkeleton(source, filename, {
        comments: options.comments ?? "jsdoc",
        clean: true,
        stripInternal: options.stripInternal ?? false,
        exportsOnly: true,
      });
      if (out.length > 0) {
        const reparsed = parseSync(filename, out);
        expect(reparsed.errors, `output should reparse cleanly:\n${out}`).toHaveLength(0);
      }
      return out;
    }

    it("drops unexported helpers, local constants, and unused types", () => {
      const out = runExportsOnly(
        [
          `/** Private helper */`,
          `function helper(x: number): number { return x + 1; }`,
          `const SECRET = 42;`,
          `type UnusedType = string;`,
          `/** Public API */`,
          `export function greet(name: string): string {`,
          `  return helper(SECRET) + name;`,
          `}`,
        ].join("\n"),
      );

      expect(out).not.toContain("helper");
      expect(out).not.toContain("Private helper");
      expect(out).not.toContain("SECRET");
      expect(out).not.toContain("UnusedType");
      expect(out).toContain("/** Public API */");
      expect(out).toContain("export function greet(name: string): string {}");
    });

    it("keeps transitive type and value dependencies", () => {
      const out = runExportsOnly(
        [
          `import { makeSchema, unusedImport } from "schema-lib";`,
          `enum Status { Active = 1, Inactive = 2 }`,
          `interface Deep { status: Status; }`,
          `type Middle = Deep;`,
          `type Unused = number;`,
          `const schema = makeSchema();`,
          `class Base {}`,
          `const key: unique symbol = Symbol();`,
          `const defaults = { retries: 3 };`,
          `export type Input = typeof schema;`,
          `export interface Output { data: Middle; }`,
          `export class Client extends Base {`,
          `  [key](): void { console.log("hi"); }`,
          `}`,
          `export const config = defaults;`,
        ].join("\n"),
      );

      expect(out).toContain(`import { makeSchema } from "schema-lib";`);
      expect(out).not.toContain("unusedImport");
      expect(out).toContain("enum Status");
      expect(out).toContain("interface Deep");
      expect(out).toContain("type Middle = Deep;");
      expect(out).not.toContain("type Unused");
      expect(out).toContain("const schema = makeSchema();");
      expect(out).toContain("class Base {}");
      expect(out).toContain("const key: unique symbol = Symbol();");
      expect(out).toContain("const defaults = { retries: 3 };");
      expect(out).toContain("export type Input = typeof schema;");
      expect(out).toContain("export class Client extends Base");
      expect(out).toContain("[key](): void {}");
      expect(out).toContain("export const config = defaults;");
    });

    it("keeps post-hoc exports with multiple aliases", () => {
      const out = runExportsOnly(
        [
          `function foo(n: number): number { return n; }`,
          `function unused(): void {}`,
          `export { foo as bar, foo as baz };`,
        ].join("\n"),
      );

      expect(out).toContain("function foo(n: number): number {}");
      expect(out).toContain("export { foo as bar, foo as baz };");
      expect(out).not.toContain("unused");
    });

    it("prunes unused declarators in multi-declarator VariableDeclaration", () => {
      const out = runExportsOnly(
        [
          `const a = 1, b = secret();`,
          `const c = secret2(), d = 2, e = secret3();`,
          `export { a, d };`,
          `export const x = 1, y = 2;`,
        ].join("\n"),
      );

      expect(out).toContain("const a = 1;");
      expect(out).toContain("const d = 2;");
      expect(out).toContain("export const x = 1, y = 2;");
      expect(out).not.toContain("secret");
      expect(out).not.toContain("b =");
      expect(out).not.toContain("c =");
      expect(out).not.toContain("e =");
    });

    it("trims unused import specifiers and drops unused or side-effect imports", () => {
      const out = runExportsOnly(
        [
          `import "./polyfill";`,
          `import { CompletelyUnused } from "dead";`,
          `import { Used, Unused } from "x";`,
          `import type { TypeUsed, TypeUnused } from "y";`,
          `import DefaultUsed, { UnusedNamed } from "z";`,
          `import UnusedDefault, { UsedNamed } from "w";`,
          `export const val: TypeUsed = Used(DefaultUsed, UsedNamed);`,
        ].join("\n"),
      );

      expect(out).not.toContain("polyfill");
      expect(out).not.toContain("CompletelyUnused");
      expect(out).not.toContain("Unused");
      expect(out).toContain(`import { Used } from "x";`);
      expect(out).toContain(`import type { TypeUsed } from "y";`);
      expect(out).toContain(`import DefaultUsed from "z";`);
      expect(out).toContain(`import { UsedNamed } from "w";`);
    });

    it("preserves default exports, re-exports, export=, and ambient module/global augmentations", () => {
      const defaultLiteral = runExportsOnly(`const dead = 1;\nexport default 42;`);
      expect(defaultLiteral).toBe("export default 42;");

      const defaultArrow = runExportsOnly(`const dead = 1;\nexport default () => 1;`);
      expect(defaultArrow).toBe("export default () => {};");

      const reExports = runExportsOnly(
        [`const dead = 1;`, `export * from "./a";`, `export * as ns from "./b";`].join("\n"),
      );
      expect(reExports).toBe(`export * from "./a";\nexport * as ns from "./b";`);

      const exportAssign = runExportsOnly(
        [`function foo(): number { return 1; }`, `function dead(): void {}`, `export = foo;`].join(
          "\n",
        ),
      );
      expect(exportAssign).toContain("function foo(): number {}");
      expect(exportAssign).toContain("export = foo;");
      expect(exportAssign).not.toContain("dead");

      const ambient = runExportsOnly(
        [
          `type Extra = string;`,
          `type Dead = number;`,
          `declare module "foo" {`,
          `  interface Bar { extra: Extra; }`,
          `}`,
          `declare global {`,
          `  interface Window { __app?: Extra; }`,
          `}`,
        ].join("\n"),
      );
      expect(ambient).toContain("type Extra = string;");
      expect(ambient).toContain(`declare module "foo"`);
      expect(ambient).toContain("declare global");
      expect(ambient).not.toContain("Dead");
    });

    it("prioritizes stripInternal over exportsOnly for both exported and referenced internal items", () => {
      const internalExportOnly = runExportsOnly(
        [
          `type Helper = string;`,
          `/** @internal */`,
          `export function hidden(x: Helper): void {}`,
        ].join("\n"),
        { stripInternal: true },
      );
      expect(internalExportOnly).toBe("");

      const internalDep = runExportsOnly(
        [
          `/** @internal */`,
          `type SecretType = string;`,
          `export type PublicAlias = SecretType;`,
        ].join("\n"),
        { stripInternal: true },
      );
      expect(internalDep).not.toContain("type SecretType");
      expect(internalDep).toBe("export type PublicAlias = SecretType;");
    });

    it("does not retain shadowed identifiers or non-computed property names", () => {
      const out = runExportsOnly(
        [
          `type T = string;`,
          `const x = secret();`,
          `const foo = secret2();`,
          `export function f<T>(x: number): T { return x as unknown as T; }`,
          `export interface Opts { foo: number; }`,
        ].join("\n"),
      );

      expect(out).not.toContain("type T = string");
      expect(out).not.toContain("secret");
      expect(out).toContain("export function f<T>(x: number): T {}");
      expect(out).toContain("export interface Opts { foo: number; }");
    });

    it("tracks type and value scopes separately", () => {
      const paramDoesNotShadowType = runExportsOnly(
        [`type Result = string;`, `export declare function f(Result: number): Result;`].join("\n"),
      );
      expect(paramDoesNotShadowType).toContain("type Result = string;");
      expect(paramDoesNotShadowType).toContain(
        "export declare function f(Result: number): Result;",
      );

      const typeParamDoesNotShadowTypeof = runExportsOnly(
        [`const T = 1;`, `export type X<T> = typeof T;`].join("\n"),
      );
      expect(typeParamDoesNotShadowTypeof).toContain("const T = 1;");
      expect(typeParamDoesNotShadowTypeof).toContain("export type X<T> = typeof T;");

      const paramStillShadowsTypeof = runExportsOnly(
        [`const x = secret();`, `export function f(x: number): typeof x { return x; }`].join("\n"),
      );
      expect(paramStillShadowsTypeof).not.toContain("secret");
      expect(paramStillShadowsTypeof).toBe("export function f(x: number): typeof x {}");

      const typeRefDoesNotPullSameNameValue = runExportsOnly(
        [`const Foo = secret();`, `type Foo = string;`, `export type Bar = Foo;`].join("\n"),
      );
      expect(typeRefDoesNotPullSameNameValue).not.toContain("secret");
      expect(typeRefDoesNotPullSameNameValue).toContain("type Foo = string;");
      expect(typeRefDoesNotPullSameNameValue).toContain("export type Bar = Foo;");

      const typeOnlyImportWithTypeof = runExportsOnly(
        [
          `import type { Foo, Unused } from "./foo";`,
          `import { type Bar, UnusedVal } from "./bar";`,
          `export type X = typeof Foo;`,
          `export type Y = typeof Bar;`,
        ].join("\n"),
      );
      expect(typeOnlyImportWithTypeof).toContain(`import type { Foo } from "./foo";`);
      expect(typeOnlyImportWithTypeof).toContain(`import { type Bar } from "./bar";`);
      expect(typeOnlyImportWithTypeof).not.toContain("Unused");

      const defaultExportInterface = runExportsOnly(
        [
          `interface Foo { x: string; }`,
          `interface Unused { y: number; }`,
          `export default Foo;`,
        ].join("\n"),
      );
      expect(defaultExportInterface).toContain("interface Foo { x: string; }");
      expect(defaultExportInterface).toContain("export default Foo;");
      expect(defaultExportInterface).not.toContain("Unused");

      const exportTypeOfValue = runExportsOnly(
        [`const foo = 1;`, `const unused = 2;`, `export type { foo };`].join("\n"),
      );
      expect(exportTypeOfValue).toContain("const foo = 1;");
      expect(exportTypeOfValue).toContain("export type { foo };");
      expect(exportTypeOfValue).not.toContain("unused");
    });

    it("keeps lowercase root objects referenced by JSX member expressions", () => {
      const importedMember = runExportsOnly(
        [`import icons from "icons";`, `export const view = <icons.Home />;`].join("\n"),
        { filename: "view.tsx" },
      );
      expect(importedMember).toContain(`import icons from "icons";`);
      expect(importedMember).toContain("export const view = <icons.Home />;");

      const localMember = runExportsOnly(
        [
          `const ui = { Card: () => null };`,
          `const div = "not-a-component";`,
          `export const view = <ui.Card><div /></ui.Card>;`,
        ].join("\n"),
        { filename: "view.tsx" },
      );
      expect(localMember).toContain("const ui = { Card: () => {} };");
      expect(localMember).not.toContain("not-a-component");
      expect(localMember).toContain("export const view = <ui.Card><div /></ui.Card>;");
    });

    it("returns empty string when file has no exports", () => {
      const out = runExportsOnly(
        [`/** Some JSDoc */`, `const x = 1;`, `function helper() { return x; }`].join("\n"),
      );
      expect(out).toBe("");
    });
  });
});

describe("transformSkeletonDetailed & transformDeclarationDetailed", () => {
  it("indexes overloaded functions with distinct ids, outputRanges, and sources", () => {
    const source = [
      `export function f(x: string): string;`,
      `export function f(x: number): number;`,
      `export function f(x: string | number): string | number {`,
      `  return x;`,
      `}`,
    ].join("\n");

    const res = transformSkeletonDetailed(
      source,
      "overloads.ts",
      { comments: "none", clean: true },
      "src/overloads.ts",
    );

    expect(res.declarations).toHaveLength(3);
    const ids = res.declarations.map((d) => d.id);
    expect(new Set(ids).size).toBe(3);
    expect(res.declarations[0]?.source?.range.start.line).toBe(1);
    expect(res.declarations[1]?.source?.range.start.line).toBe(2);
    expect(res.declarations[2]?.source?.range.start.line).toBe(3);
    expect(res.declarations[2]?.source?.range.end.line).toBe(5);
    expect(res.declarations[2]?.text).toBe(
      "export function f(x: string | number): string | number {}",
    );
    expect(res.exports).toEqual([
      { kind: "local", exportName: "f", localName: "f", declarationId: ids[0] },
      { kind: "local", exportName: "f", localName: "f", declarationId: ids[1] },
      { kind: "local", exportName: "f", localName: "f", declarationId: ids[2] },
    ]);
  });

  it("links multiple aliased exports to the same declarationId", () => {
    const source = [
      `function foo() {`,
      `  return 1;`,
      `}`,
      `export { foo as bar, foo as baz };`,
    ].join("\n");

    const res = transformSkeletonDetailed(
      source,
      "alias.ts",
      { comments: "none", clean: true, exportsOnly: true },
      "src/alias.ts",
    );

    expect(res.declarations).toHaveLength(1);
    const decl = res.declarations[0]!;
    expect(decl.name).toBe("foo");
    expect(decl.kind).toBe("function");
    expect(decl.source).toEqual({
      path: "src/alias.ts",
      range: { start: { line: 1, column: 1 }, end: { line: 3, column: 2 } },
    });
    expect(res.exports).toEqual([
      { kind: "local", exportName: "bar", localName: "foo", declarationId: decl.id },
      { kind: "local", exportName: "baz", localName: "foo", declarationId: decl.id },
    ]);
  });

  it("indexes anonymous default functions and default expressions", () => {
    const anonFn = transformSkeletonDetailed(
      `export default function () {\n  return 1;\n}`,
      "anon.ts",
      { comments: "none", clean: true },
      "src/anon.ts",
    );
    expect(anonFn.declarations).toHaveLength(1);
    expect(anonFn.declarations[0]).toMatchObject({
      name: null,
      kind: "function",
      text: "export default function () {}",
    });
    expect(anonFn.exports).toEqual([
      {
        kind: "local",
        exportName: "default",
        localName: null,
        declarationId: anonFn.declarations[0]!.id,
      },
    ]);

    const defaultExpr = transformSkeletonDetailed(
      `export default 42;`,
      "expr.ts",
      { comments: "none", clean: true },
      "src/expr.ts",
    );
    expect(defaultExpr.declarations).toHaveLength(1);
    expect(defaultExpr.declarations[0]).toMatchObject({
      name: null,
      kind: "default-expression",
      text: "export default 42;",
    });
    expect(defaultExpr.exports).toEqual([
      {
        kind: "local",
        exportName: "default",
        localName: null,
        declarationId: defaultExpr.declarations[0]!.id,
      },
    ]);
  });

  it("indexes re-exports and star exports", () => {
    const source = [
      `export { a as b } from "./x";`,
      `export * from "./y";`,
      `export * as ns from "./z";`,
    ].join("\n");

    const res = transformSkeletonDetailed(
      source,
      "reexport.ts",
      { comments: "none", clean: true },
      "src/reexport.ts",
    );

    expect(res.declarations).toEqual([]);
    expect(res.exports).toEqual([
      { kind: "reexport", exportName: "b", importedName: "a", source: "./x" },
      { kind: "star", exportName: null, source: "./y" },
      { kind: "star", exportName: "ns", source: "./z" },
    ]);
  });

  it("indexes multi-declarator variables with unique ids and accurate source mapping", () => {
    const multiExport = transformSkeletonDetailed(
      `export const a = 1, b = 2;`,
      "multi.ts",
      { comments: "none", clean: true },
      "src/multi.ts",
    );
    expect(multiExport.declarations).toHaveLength(2);
    expect(multiExport.declarations[0]?.name).toBe("a");
    expect(multiExport.declarations[1]?.name).toBe("b");
    expect(multiExport.declarations[0]?.id).not.toBe(multiExport.declarations[1]?.id);
    expect(multiExport.exports).toEqual([
      {
        kind: "local",
        exportName: "a",
        localName: "a",
        declarationId: multiExport.declarations[0]!.id,
      },
      {
        kind: "local",
        exportName: "b",
        localName: "b",
        declarationId: multiExport.declarations[1]!.id,
      },
    ]);

    const pruned = transformSkeletonDetailed(
      `const a = 1, b = secret();\nexport { a };`,
      "pruned.ts",
      { comments: "none", clean: true, exportsOnly: true },
      "src/pruned.ts",
    );
    expect(pruned.declarations).toHaveLength(1);
    expect(pruned.declarations[0]?.name).toBe("a");
    expect(pruned.declarations[0]?.source?.range.start).toEqual({ line: 1, column: 7 });
    expect(pruned.exports).toEqual([
      {
        kind: "local",
        exportName: "a",
        localName: "a",
        declarationId: pruned.declarations[0]!.id,
      },
    ]);
  });

  it("indexes classes and namespaces as single top-level declarations without member expansion", () => {
    const source = [
      `export class Service {`,
      `  method(): number {`,
      `    return 1;`,
      `  }`,
      `}`,
      `export namespace Util {`,
      `  export const version = 1;`,
      `}`,
    ].join("\n");

    const res = transformSkeletonDetailed(
      source,
      "containers.ts",
      { comments: "none", clean: true },
      "src/containers.ts",
    );

    expect(res.declarations.map((d) => ({ name: d.name, kind: d.kind }))).toEqual([
      { name: "Service", kind: "class" },
      { name: "Util", kind: "namespace" },
    ]);
    expect(res.declarations[0]?.source?.range.start.line).toBe(1);
    expect(res.declarations[0]?.source?.range.end.line).toBe(5);
    expect(res.declarations[1]?.source?.range.start.line).toBe(6);
    expect(res.declarations[1]?.source?.range.end.line).toBe(8);
  });

  it("handles CRLF and Unicode/emoji without shifting line/column/source positions", () => {
    const source = [
      `// 削除されるコメント 🚀`,
      `export const greeting = "こんにちは 🎉";`,
      `export function run(x: number): number {`,
      `  const msg = "テスト";`,
      `  return x + msg.length;`,
      `}`,
    ].join("\r\n");

    const res = transformSkeletonDetailed(
      source,
      "unicode.ts",
      { comments: "none", clean: true },
      "src/unicode.ts",
    );

    expect(res.declarations).toHaveLength(2);
    expect(res.declarations[0]?.outputRange.start).toEqual({ line: 1, column: 1 });
    expect(res.declarations[0]?.text).toBe(`export const greeting = "こんにちは 🎉";`);
    expect(res.declarations[0]?.source?.range.start).toEqual({ line: 2, column: 1 });

    expect(res.declarations[1]?.outputRange.start).toEqual({ line: 2, column: 1 });
    expect(res.declarations[1]?.text).toBe(`export function run(x: number): number {}`);
    expect(res.declarations[1]?.source).toEqual({
      path: "src/unicode.ts",
      range: { start: { line: 3, column: 1 }, end: { line: 6, column: 2 } },
    });
  });

  it("sets source to null in transformDeclarationDetailed while indexing declarations and exports", () => {
    const dtsSource = [
      `export declare function add(a: number, b: number): number;`,
      `export type Num = number;`,
    ].join("\n");

    const res = transformDeclarationDetailed(
      dtsSource,
      { comments: "none", clean: true },
      "packages/math/src/index.d.ts",
    );

    expect(res.declarations).toHaveLength(2);
    expect(res.declarations[0]).toMatchObject({
      id: "packages/math/src/index.d.ts#L1:1",
      name: "add",
      kind: "function",
      source: null,
    });
    expect(res.declarations[1]).toMatchObject({
      id: "packages/math/src/index.d.ts#L2:1",
      name: "Num",
      kind: "type",
      source: null,
    });
    expect(res.exports).toEqual([
      {
        kind: "local",
        exportName: "add",
        localName: "add",
        declarationId: "packages/math/src/index.d.ts#L1:1",
      },
      {
        kind: "local",
        exportName: "Num",
        localName: "Num",
        declarationId: "packages/math/src/index.d.ts#L2:1",
      },
    ]);
  });

  it("preserves exports of imported bindings across named, type-only, namespace, and default imports", () => {
    const source = [
      `import { foo as local } from "./dep";`,
      `import type { FooType } from "./types";`,
      `import * as ns from "./ns";`,
      `import Def from "./def";`,
      `export { local as publicName };`,
      `export type { FooType };`,
      `export { ns };`,
      `export default Def;`,
    ].join("\n");

    const skel = transformSkeletonDetailed(
      source,
      "barrel.ts",
      { comments: "none", clean: true, exportsOnly: true },
      "src/barrel.ts",
    );
    expect(skel.declarations).toEqual([]);
    expect(skel.exports).toEqual([
      { kind: "reexport", exportName: "publicName", importedName: "foo", source: "./dep" },
      { kind: "reexport", exportName: "FooType", importedName: "FooType", source: "./types" },
      { kind: "star", exportName: "ns", source: "./ns" },
      { kind: "reexport", exportName: "default", importedName: "default", source: "./def" },
    ]);

    const dts = transformDeclarationDetailed(
      source,
      { comments: "none", clean: true },
      "src/barrel.d.ts",
    );
    expect(dts.declarations).toEqual([]);
    expect(dts.exports).toEqual(skel.exports);
  });

  it("counts CR, U+2028, and U+2029 line terminators in declaration ids and ranges", () => {
    for (const sep of ["\r", "\u2028", "\u2029"]) {
      const source = `const a = 1;${sep}export const b = 2;`;
      const res = transformSkeletonDetailed(
        source,
        "sep.ts",
        { comments: "none", clean: true },
        "src/sep.ts",
      );
      expect(res.declarations).toHaveLength(2);
      expect(res.declarations[1]).toMatchObject({
        id: "src/sep.ts#L2:1",
        name: "b",
        outputRange: {
          start: { line: 2, column: 1 },
        },
        source: {
          path: "src/sep.ts",
          range: {
            start: { line: 2, column: 1 },
          },
        },
      });
    }
  });
});
