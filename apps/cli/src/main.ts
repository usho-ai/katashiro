import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  commentModeSchema,
  extractionScopeSchema,
  extractSignatures,
  outputFormatSchema,
  outputLayoutSchema,
  renderSignatures,
} from "@org/core";
import { defineCommand } from "hacksh";
import { z } from "zod";

function collectTargets(positionals: readonly string[], pkgFlags: readonly string[]): string[] {
  const targets: string[] = [];
  for (const item of [...pkgFlags, ...positionals]) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        targets.push(trimmed);
      }
    }
  }
  return targets;
}

export const main = defineCommand({
  name: "signatures",
  version: "0.0.0",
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
      .default("all")
      .meta({ description: "Extraction scope", valueName: "SCOPE" }),
    public: z
      .boolean()
      .default(false)
      .meta({ description: "Extract only public entry-point APIs (shorthand for --scope public)" }),
    comments: commentModeSchema
      .default("jsdoc")
      .meta({ description: "Comment preservation mode", valueName: "MODE" }),
    stripInternal: z.boolean().default(false).meta({ description: "Strip @internal declarations" }),
    clean: z
      .boolean()
      .default(true)
      .meta({ description: "Clean directives, empty exports, and extra blank lines" }),
    layout: outputLayoutSchema
      .default("single")
      .meta({ description: "Output layout", valueName: "LAYOUT" }),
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
    const scope = args.public ? "public" : args.scope;
    const layout = args.split ? "split" : args.layout;
    const outPath = args.out;

    if (layout === "split" && outPath === undefined) {
      logger.error("--layout split (or --split) requires --out <dir>");
      return 2;
    }

    const targets = collectTargets(args.positionals, args.pkg);
    const cwd = args.cwd ?? process.cwd();

    let result;
    try {
      result = await extractSignatures({
        cwd,
        packages: targets.length > 0 ? targets : undefined,
        scope,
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
    if (result.packages.length > 0 && !emittedAnyFile && result.warnings.length > 0) {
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
