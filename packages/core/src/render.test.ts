import { describe, expect, it } from "vite-plus/test";

import { renderSignatures, sanitizePackageFilename } from "./render.ts";
import type { ExtractionResult } from "./types.ts";

const fixtureResult: ExtractionResult = {
  cwd: "/repo",
  scope: "public",
  emit: "dts",
  warnings: ["minor warning"],
  packages: [
    {
      packageName: "@katashiro/core",
      packageDir: "/repo/packages/core",
      relativeDir: "packages/core",
      warnings: [],
      usage: {
        usedBy: ["@katashiro/cli"],
        subpaths: {
          ".": { kind: "named", names: ["add"], usedBy: ["@katashiro/cli"] },
        },
      },
      files: [
        {
          relativePath: "packages/core/src/index.d.ts",
          content: "export declare function add(a: number, b: number): number;",
          declarations: [
            {
              id: "packages/core/src/index.d.ts#L1:1",
              name: "add",
              kind: "function",
              text: "export declare function add(a: number, b: number): number;",
              outputRange: {
                start: { line: 1, column: 1 },
                end: { line: 1, column: 57 },
              },
              source: null,
            },
          ],
          exports: [
            {
              kind: "local",
              exportName: "add",
              localName: "add",
              declarationId: "packages/core/src/index.d.ts#L1:1",
            },
          ],
        },
      ],
    },
    {
      packageName: "plain-utils",
      packageDir: "/repo/packages/utils",
      relativeDir: "packages/utils",
      warnings: ["minor warning"],
      files: [
        {
          relativePath: "packages/utils/src/index.d.ts",
          content: "export declare const VERSION: string;",
          declarations: [
            {
              id: "packages/utils/src/index.d.ts#L1:1",
              name: "VERSION",
              kind: "variable",
              text: "export declare const VERSION: string;",
              outputRange: {
                start: { line: 1, column: 1 },
                end: { line: 1, column: 38 },
              },
              source: null,
            },
          ],
          exports: [
            {
              kind: "local",
              exportName: "VERSION",
              localName: "VERSION",
              declarationId: "packages/utils/src/index.d.ts#L1:1",
            },
          ],
        },
      ],
    },
  ],
};

describe("sanitizePackageFilename", () => {
  it("sanitizes scoped and unscoped package names", () => {
    expect(sanitizePackageFilename("@katashiro/core", "text")).toBe("katashiro__core.d.ts");
    expect(sanitizePackageFilename("@katashiro/core", "text", "dts")).toBe("katashiro__core.d.ts");
    expect(sanitizePackageFilename("@katashiro/core", "text", "skeleton")).toBe(
      "katashiro__core.ts",
    );
    expect(sanitizePackageFilename("@katashiro/core", "md")).toBe("katashiro__core.md");
    expect(sanitizePackageFilename("@katashiro/core", "md", "skeleton")).toBe("katashiro__core.md");
    expect(sanitizePackageFilename("@katashiro/core", "json")).toBe("katashiro__core.json");
    expect(sanitizePackageFilename("@katashiro/core", "json", "skeleton")).toBe(
      "katashiro__core.json",
    );
    expect(sanitizePackageFilename("plain-utils", "text")).toBe("plain-utils.d.ts");
    expect(sanitizePackageFilename("plain-utils", "text", "skeleton")).toBe("plain-utils.ts");
  });
});

describe("renderSignatures", () => {
  it("renders single text output with file headers", () => {
    const out = renderSignatures(fixtureResult, { format: "text", layout: "single" });
    expect(out.kind).toBe("single");
    if (out.kind === "single") {
      expect(out.content).toContain("// === packages/core/src/index.d.ts ===");
      expect(out.content).toContain("export declare function add(a: number, b: number): number;");
      expect(out.content).toContain("// === packages/utils/src/index.d.ts ===");
    }
  });

  it("renders single markdown output with package and file headings", () => {
    const out = renderSignatures(fixtureResult, { format: "md", layout: "single" });
    expect(out.kind).toBe("single");
    if (out.kind === "single") {
      expect(out.content).toContain("# @katashiro/core");
      expect(out.content).toContain("## `packages/core/src/index.d.ts`");
      expect(out.content).toContain("```ts\nexport declare function add");
      expect(out.content).toContain("# plain-utils");
    }
  });

  it("renders single JSON output with packages and warnings without absolute packageDir", () => {
    const out = renderSignatures(fixtureResult, { format: "json", layout: "single" });
    expect(out.kind).toBe("single");
    if (out.kind === "single") {
      const parsed: unknown = JSON.parse(out.content);
      expect(parsed).toMatchObject({
        schemaVersion: 1,
        scope: "public",
        emit: "dts",
        warnings: ["minor warning"],
        packages: [
          {
            packageName: "@katashiro/core",
            usage: {
              usedBy: ["@katashiro/cli"],
            },
            files: [
              {
                relativePath: "packages/core/src/index.d.ts",
                declarations: [
                  {
                    id: "packages/core/src/index.d.ts#L1:1",
                    name: "add",
                    kind: "function",
                    source: null,
                  },
                ],
                exports: [
                  {
                    kind: "local",
                    exportName: "add",
                    localName: "add",
                    declarationId: "packages/core/src/index.d.ts#L1:1",
                  },
                ],
              },
            ],
          },
          {
            packageName: "plain-utils",
          },
        ],
      });
      expect(out.content).not.toContain("/repo/packages/core");
    }
  });

  it("expands markdown fences when content contains triple backticks", () => {
    const fencedResult: ExtractionResult = {
      cwd: "/repo",
      scope: "public",
      emit: "dts",
      warnings: [],
      packages: [
        {
          packageName: "@katashiro/fenced",
          packageDir: "/repo/packages/fenced",
          relativeDir: "packages/fenced",
          warnings: [],
          files: [
            {
              relativePath: "packages/fenced/src/index.d.ts",
              content:
                "/**\n * ```ts\n * add(1, 2)\n * ```\n */\nexport declare function add(): void;",
              declarations: [],
              exports: [],
            },
          ],
        },
      ],
    };

    const out = renderSignatures(fencedResult, { format: "md", layout: "single" });
    expect(out.kind).toBe("single");
    if (out.kind === "single") {
      expect(out.content).toContain("````ts\n");
      expect(out.content).toContain("\n````");
    }
  });

  it("deduplicates split filenames case-insensitively", () => {
    const collidingResult: ExtractionResult = {
      cwd: "/repo",
      scope: "public",
      emit: "dts",
      warnings: [],
      packages: [
        {
          packageName: "Foo",
          packageDir: "/repo/a",
          relativeDir: "a",
          warnings: [],
          files: [],
        },
        {
          packageName: "foo",
          packageDir: "/repo/b",
          relativeDir: "b",
          warnings: [],
          files: [],
        },
      ],
    };

    const out = renderSignatures(collidingResult, { format: "text", layout: "split" });
    expect(out.kind).toBe("split");
    if (out.kind === "split") {
      expect(out.files.map((f) => f.filename)).toEqual(["Foo.d.ts", "foo-2.d.ts"]);
    }
  });

  it("renders split output per package", () => {
    const out = renderSignatures(fixtureResult, { format: "md", layout: "split" });
    expect(out.kind).toBe("split");
    if (out.kind === "split") {
      expect(out.files).toHaveLength(2);
      expect(out.files[0]?.filename).toBe("katashiro__core.md");
      expect(out.files[0]?.packageName).toBe("@katashiro/core");
      expect(out.files[0]?.content).toContain("# @katashiro/core");
      expect(out.files[1]?.filename).toBe("plain-utils.md");
      expect(out.files[1]?.content).toContain("# plain-utils");
    }
  });

  it("uses .ts extension for split text output when emit is skeleton", () => {
    const skeletonResult: ExtractionResult = {
      ...fixtureResult,
      scope: "all",
      emit: "skeleton",
    };

    const out = renderSignatures(skeletonResult, { format: "text", layout: "split" });
    expect(out.kind).toBe("split");
    if (out.kind === "split") {
      expect(out.files.map((f) => f.filename)).toEqual(["katashiro__core.ts", "plain-utils.ts"]);
    }
  });

  it("includes schemaVersion: 1 in split JSON output", () => {
    const out = renderSignatures(fixtureResult, { format: "json", layout: "split" });
    expect(out.kind).toBe("split");
    if (out.kind === "split") {
      expect(out.files).toHaveLength(2);
      const parsed: unknown = JSON.parse(out.files[0]?.content ?? "");
      expect(parsed).toMatchObject({
        schemaVersion: 1,
        scope: "public",
        emit: "dts",
        package: {
          packageName: "@katashiro/core",
        },
      });
    }
  });
});
