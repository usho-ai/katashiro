import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  commentModeSchema,
  emitModeSchema,
  extractionScopeSchema,
  extractSignatures,
  outputFormatSchema,
  outputLayoutSchema,
  renderSignatures,
  type ExtractionScope,
  type OutputLayout,
} from "@katashiro/core";
import { defineCommand } from "hacksh";
import { z } from "zod";

import pkg from "../package.json" with { type: "json" };

function splitCommaValues(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of values) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        out.push(trimmed);
      }
    }
  }
  return out;
}

export const main = defineCommand({
  name: "katashiro",
  version: pkg.version,
  description: "Extract TypeScript declarations and public API signatures",
  args: z.object({
    positionals: z
      .array(z.string())
      .default([])
      .meta({ title: "TARGETS", description: "Target package names or directories" }),
    cwd: z
      .string()
      .optional()
      .meta({ description: "Workspace or package directory", valueName: "DIR" }),
    pkg: z
      .array(z.string())
      .default([])
      .meta({ description: "Target package name or path (repeatable)", valueName: "PKG" }),
    scope: extractionScopeSchema
      .optional()
      .meta({ description: "Extraction scope (default: all)", valueName: "SCOPE" }),
    public: z
      .boolean()
      .default(false)
      .meta({ description: "Extract only public entry-point APIs (shorthand for --scope public)" }),
    usedBy: z.array(z.string()).default([]).meta({
      description: "Filter --scope used to specific consumer packages (repeatable)",
      valueName: "PKG",
    }),
    emit: emitModeSchema.default("dts").meta({ description: "Emission mode", valueName: "MODE" }),
    comments: commentModeSchema
      .default("jsdoc")
      .meta({ description: "Comment preservation mode", valueName: "MODE" }),
    stripInternal: z.boolean().default(false).meta({ description: "Strip @internal declarations" }),
    clean: z
      .boolean()
      .default(true)
      .meta({ description: "Clean directives, empty exports, and extra blank lines" }),
    layout: outputLayoutSchema
      .optional()
      .meta({ description: "Output layout (default: single)", valueName: "LAYOUT" }),
    split: z
      .boolean()
      .default(false)
      .meta({ description: "Write one file per package (shorthand for --layout split)" }),
    format: outputFormatSchema
      .default("text")
      .meta({ description: "Output format", valueName: "FORMAT" }),
    out: z.string().optional().meta({
      description: "Output file (single) or directory (split)",
      alias: "o",
      valueName: "PATH",
    }),
    compiler: z
      .string()
      .optional()
      .meta({ description: "Path to TypeScript compiler binary", valueName: "PATH" }),
  }),
  async run({ args, output, logger }) {
    const usedBy = splitCommaValues(args.usedBy);
    const hasUsedBy = usedBy.length > 0;

    if (args.public && args.scope !== undefined && args.scope !== "public") {
      logger.error(`--public cannot be combined with --scope ${args.scope}`);
      return 2;
    }
    if (hasUsedBy && args.public) {
      logger.error("--used-by cannot be combined with --public");
      return 2;
    }
    if (hasUsedBy && args.scope !== undefined && args.scope !== "used") {
      logger.error(`--used-by cannot be combined with --scope ${args.scope}`);
      return 2;
    }
    if (args.split && args.layout !== undefined && args.layout !== "split") {
      logger.error(`--split cannot be combined with --layout ${args.layout}`);
      return 2;
    }

    const scope: ExtractionScope = args.public
      ? "public"
      : hasUsedBy
        ? "used"
        : (args.scope ?? "all");

    if (args.emit === "skeleton" && scope !== "all" && scope !== "exports") {
      logger.error(`--emit skeleton cannot be combined with --scope ${scope}`);
      return 2;
    }
    if (args.emit === "dts" && scope === "exports") {
      logger.error("--scope exports is only supported with --emit skeleton");
      return 2;
    }

    const layout: OutputLayout = args.split ? "split" : (args.layout ?? "single");
    const outPath = args.out;

    if (layout === "split" && outPath === undefined) {
      logger.error("--layout split (or --split) requires --out <dir>");
      return 2;
    }

    const targets = splitCommaValues([...args.pkg, ...args.positionals]);
    const cwd = args.cwd ?? process.cwd();

    let result;
    try {
      result = await extractSignatures({
        cwd,
        packages: targets.length > 0 ? targets : undefined,
        scope,
        emit: args.emit,
        usedBy: hasUsedBy ? usedBy : undefined,
        comments: args.comments,
        stripInternal: args.stripInternal,
        clean: args.clean,
        compiler: args.compiler,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(message);
      return 1;
    }

    for (const warning of result.warnings) {
      logger.warn(warning);
    }

    const emittedAnyFile = result.packages.some((pkg) => pkg.files.length > 0);
    const hasFailureWarning = result.warnings.some(
      (warning) =>
        warning.includes("emitted no declarations") || warning.includes("failed to parse"),
    );
    if (
      result.packages.length > 0 &&
      !emittedAnyFile &&
      result.warnings.length > 0 &&
      ((scope !== "used" && scope !== "exports") || hasFailureWarning)
    ) {
      logger.error("No declarations were extracted due to compiler or configuration errors");
      return 1;
    }

    const rendered = renderSignatures(result, {
      format: args.format,
      layout,
    });

    try {
      switch (rendered.kind) {
        case "single": {
          if (outPath !== undefined) {
            const absOut = path.resolve(outPath);
            await mkdir(path.dirname(absOut), { recursive: true });
            const text = rendered.content.length > 0 ? `${rendered.content}\n` : "";
            await writeFile(absOut, text, "utf8");
          } else if (rendered.content.length > 0) {
            output.println(rendered.content);
          }
          return 0;
        }
        case "split": {
          if (outPath === undefined) {
            logger.error("--layout split (or --split) requires --out <dir>");
            return 2;
          }
          const absDir = path.resolve(outPath);
          await mkdir(absDir, { recursive: true });
          for (const file of rendered.files) {
            const text = file.content.length > 0 ? `${file.content}\n` : "";
            await writeFile(path.join(absDir, file.filename), text, "utf8");
          }
          return 0;
        }
        default: {
          const _exhaustive: never = rendered;
          return _exhaustive;
        }
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(message);
      return 1;
    }
  },
});
