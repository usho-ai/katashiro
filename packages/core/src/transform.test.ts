import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

import { transformDeclaration, transformSkeleton } from "./transform.ts";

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
});
