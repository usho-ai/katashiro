import { z } from "zod";

export const extractionScopeSchema = z.enum(["all", "exports", "public", "used"]);
export type ExtractionScope = z.infer<typeof extractionScopeSchema>;

export const emitModeSchema = z.enum(["dts", "skeleton"]);
export type EmitMode = z.infer<typeof emitModeSchema>;

export const commentModeSchema = z.enum(["all", "jsdoc", "none"]);
export type CommentMode = z.infer<typeof commentModeSchema>;

export const outputFormatSchema = z.enum(["text", "md", "json"]);
export type OutputFormat = z.infer<typeof outputFormatSchema>;

export const outputLayoutSchema = z.enum(["single", "split"]);
export type OutputLayout = z.infer<typeof outputLayoutSchema>;

export interface DiscoveredEntryPoint {
  readonly exportPath: string;
  readonly sourcePath: string;
  readonly relativeSourcePath: string;
}

export interface DiscoveredPackage {
  readonly name: string;
  readonly dir: string;
  readonly relativeDir: string;
  readonly tsconfigPath: string | null;
  readonly entryPoints: readonly DiscoveredEntryPoint[];
}

export interface DiscoverOptions {
  readonly cwd: string;
  readonly targets?: readonly string[];
}

export type SubpathUsage =
  | {
      readonly kind: "all";
      readonly usedBy: readonly string[];
    }
  | {
      readonly kind: "named";
      readonly names: readonly string[];
      readonly usedBy: readonly string[];
    };

export interface PackageUsage {
  readonly usedBy: readonly string[];
  readonly subpaths: Readonly<Record<string, SubpathUsage>>;
}

export interface CollectUsageOptions {
  readonly cwd: string;
  readonly packages?: readonly string[];
  readonly consumers?: readonly string[];
}

export interface UsageCollectionResult {
  readonly byPackage: Readonly<Record<string, PackageUsage>>;
  readonly warnings: readonly string[];
}

export interface ExtractOptions {
  readonly cwd: string;
  readonly packages?: readonly string[];
  readonly scope: ExtractionScope;
  readonly emit?: EmitMode;
  readonly usedBy?: readonly string[];
  readonly comments: CommentMode;
  readonly stripInternal: boolean;
  readonly clean: boolean;
  readonly compiler?: string;
}

export interface Position {
  readonly line: number;
  readonly column: number;
}

export interface Range {
  readonly start: Position;
  readonly end: Position;
}

export interface SourceLocation {
  readonly path: string;
  readonly range: Range;
}

export type DeclarationKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "namespace"
  | "default-expression";

export interface ExtractedDeclaration {
  readonly id: string;
  readonly name: string | null;
  readonly kind: DeclarationKind;
  readonly text: string;
  readonly outputRange: Range;
  readonly source: SourceLocation | null;
}

export type ExtractedExport =
  | {
      readonly kind: "local";
      readonly exportName: string;
      readonly localName: string | null;
      readonly declarationId: string;
    }
  | {
      readonly kind: "reexport";
      readonly exportName: string;
      readonly importedName: string;
      readonly source: string;
    }
  | {
      readonly kind: "star";
      readonly exportName: string | null;
      readonly source: string;
    };

export interface ExtractedFile {
  readonly relativePath: string;
  readonly content: string;
  readonly declarations: readonly ExtractedDeclaration[];
  readonly exports: readonly ExtractedExport[];
}

export interface DetailedTransformResult {
  readonly content: string;
  readonly declarations: readonly ExtractedDeclaration[];
  readonly exports: readonly ExtractedExport[];
}

export interface PackageExtractionResult {
  readonly packageName: string;
  readonly packageDir: string;
  readonly relativeDir: string;
  readonly files: readonly ExtractedFile[];
  readonly warnings: readonly string[];
  readonly usage?: PackageUsage;
}

export interface ExtractionResult {
  readonly cwd: string;
  readonly scope: ExtractionScope;
  readonly emit: EmitMode;
  readonly packages: readonly PackageExtractionResult[];
  readonly warnings: readonly string[];
}

export interface TransformOptions {
  readonly comments: CommentMode;
  readonly clean: boolean;
}

export interface SkeletonTransformOptions extends TransformOptions {
  readonly stripInternal?: boolean;
  readonly exportsOnly?: boolean;
}

export interface RenderOptions {
  readonly format: OutputFormat;
  readonly layout: OutputLayout;
}

export interface RenderedFile {
  readonly filename: string;
  readonly packageName: string;
  readonly content: string;
}

export type RenderedOutput =
  | {
      readonly kind: "single";
      readonly content: string;
    }
  | {
      readonly kind: "split";
      readonly files: readonly RenderedFile[];
    };
