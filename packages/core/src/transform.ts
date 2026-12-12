import { parseSync } from "oxc-parser";

import { collectExportsOnlyEdits } from "./skeleton-exports.ts";
import type { CommentMode, SkeletonTransformOptions, TransformOptions } from "./types.ts";

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

const TRIPLE_SLASH_REFERENCE_RE = /^\/\/\/\s*<reference\b/;
const STANDALONE_EMPTY_EXPORT_RE = /^[ \t]*export\s*\{\s*\};?[ \t]*(?:\n|$)/gm;
const IDENTIFIER_CHAR_RE = /[A-Za-z0-9_$]/;
const INTERNAL_TAG_RE = /@internal\b/;

function isJsDocComment(raw: string): boolean {
  return raw.startsWith("/**") && raw !== "/**/";
}

function shouldRemoveComment(
  type: "Line" | "Block",
  raw: string,
  comments: CommentMode,
  clean: boolean,
): boolean {
  if (type === "Line" && TRIPLE_SLASH_REFERENCE_RE.test(raw)) {
    return clean;
  }

  switch (comments) {
    case "all":
      return false;
    case "none":
      return true;
    case "jsdoc":
      return !(type === "Block" && isJsDocComment(raw));
    default: {
      const _exhaustive: never = comments;
      return _exhaustive;
    }
  }
}

function isHorizontalWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t") {
      return false;
    }
  }
  return true;
}

function expandSpanToFullLineIfAlone(source: string, start: number, end: number): TextEdit {
  const prevNewline = source.lastIndexOf("\n", start - 1);
  const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
  const nextNewline = source.indexOf("\n", end);
  const lineEnd = nextNewline === -1 ? source.length : nextNewline;

  const before = source.slice(lineStart, start);
  const after = source.slice(end, lineEnd);

  if (isHorizontalWhitespace(before) && isHorizontalWhitespace(after)) {
    const expandedEnd = nextNewline === -1 ? lineEnd : lineEnd + 1;
    return { start: lineStart, end: expandedEnd, replacement: "" };
  }

  const charBefore = start > 0 ? source[start - 1] : undefined;
  const charAfter = end < source.length ? source[end] : undefined;
  const insertSpace =
    charBefore !== undefined &&
    charAfter !== undefined &&
    IDENTIFIER_CHAR_RE.test(charBefore) &&
    IDENTIFIER_CHAR_RE.test(charAfter);

  return { start, end, replacement: insertSpace ? " " : "" };
}

function applyEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) {
    return source;
  }

  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);

  let result = "";
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.end <= cursor) {
      continue;
    }
    if (edit.start < cursor) {
      if (edit.replacement.length > 0) {
        result += edit.replacement;
      }
      cursor = edit.end;
      continue;
    }
    if (edit.start > cursor) {
      result += source.slice(cursor, edit.start);
    }
    result += edit.replacement;
    cursor = edit.end;
  }
  if (cursor < source.length) {
    result += source.slice(cursor);
  }
  return result;
}

function cleanOutput(text: string): string {
  return text
    .replace(STANDALONE_EMPTY_EXPORT_RE, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isAstNode(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string"
  );
}

function getNumericSpan(node: Record<string, unknown>): { start: number; end: number } | null {
  const start = node.start;
  const end = node.end;
  if (typeof start === "number" && typeof end === "number") {
    return { start, end };
  }
  return null;
}

function assertParsedWithoutErrors(
  filename: string,
  errors: readonly { readonly message: string }[],
): void {
  const first = errors[0];
  if (first !== undefined) {
    throw new Error(`Failed to parse ${filename}: ${first.message}`);
  }
}

function collectSkeletonBodyEdits(node: unknown, edits: TextEdit[]): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectSkeletonBodyEdits(item, edits);
    }
    return;
  }
  if (!isAstNode(node)) {
    return;
  }

  const nodeType = node.type;

  if (nodeType === "StaticBlock") {
    const span = getNumericSpan(node);
    if (span !== null) {
      edits.push({ start: span.start, end: span.end, replacement: "static {}" });
    }
    return;
  }

  let skipBody = false;
  if (
    nodeType === "FunctionDeclaration" ||
    nodeType === "FunctionExpression" ||
    nodeType === "ArrowFunctionExpression"
  ) {
    const body = node.body;
    if (
      isAstNode(body) &&
      (body.type === "BlockStatement" || nodeType === "ArrowFunctionExpression")
    ) {
      const span = getNumericSpan(body);
      if (span !== null) {
        edits.push({ start: span.start, end: span.end, replacement: "{}" });
        skipBody = true;
      }
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (skipBody && key === "body") {
      continue;
    }
    if (typeof value === "object" && value !== null) {
      collectSkeletonBodyEdits(value, edits);
    }
  }
}

export function transformDeclaration(source: string, options: TransformOptions): string {
  const normalized = source.replace(/\r\n/g, "\n");
  const parsed = parseSync("declaration.d.ts", normalized);
  assertParsedWithoutErrors("declaration.d.ts", parsed.errors);

  const edits: TextEdit[] = [];
  for (const comment of parsed.comments) {
    const raw = normalized.slice(comment.start, comment.end);
    if (shouldRemoveComment(comment.type, raw, options.comments, options.clean)) {
      edits.push(expandSpanToFullLineIfAlone(normalized, comment.start, comment.end));
    }
  }

  const output = applyEdits(normalized, edits);
  return options.clean ? cleanOutput(output) : output;
}

export function transformSkeleton(
  source: string,
  filename: string,
  options: SkeletonTransformOptions,
): string {
  const normalized = source.replace(/\r\n/g, "\n");
  const parsed = parseSync(filename, normalized);
  assertParsedWithoutErrors(filename, parsed.errors);
  const edits: TextEdit[] = [];
  const strippedInternalIndices = new Set<number>();

  if (options.stripInternal) {
    for (let i = 0; i < parsed.program.body.length; i += 1) {
      const stmt = parsed.program.body[i];
      if (stmt === undefined) {
        continue;
      }
      let leadingComment = null;
      for (const comment of parsed.comments) {
        if (comment.end <= stmt.start) {
          leadingComment = comment;
        } else {
          break;
        }
      }
      if (leadingComment !== null) {
        const between = normalized.slice(leadingComment.end, stmt.start);
        const rawComment = normalized.slice(leadingComment.start, leadingComment.end);
        if (
          leadingComment.type === "Block" &&
          isJsDocComment(rawComment) &&
          INTERNAL_TAG_RE.test(rawComment) &&
          between.trim().length === 0
        ) {
          strippedInternalIndices.add(i);
          edits.push(expandSpanToFullLineIfAlone(normalized, leadingComment.start, stmt.end));
        }
      }
    }
  }

  if (options.exportsOnly) {
    const exportsResult = collectExportsOnlyEdits(
      parsed.program.body,
      parsed.comments,
      normalized,
      strippedInternalIndices,
      expandSpanToFullLineIfAlone,
    );
    if (!exportsResult.hasExports) {
      return "";
    }
    edits.push(...exportsResult.edits);
  }

  collectSkeletonBodyEdits(parsed.program, edits);

  for (const comment of parsed.comments) {
    const raw = normalized.slice(comment.start, comment.end);
    if (shouldRemoveComment(comment.type, raw, options.comments, options.clean)) {
      edits.push(expandSpanToFullLineIfAlone(normalized, comment.start, comment.end));
    }
  }

  const output = applyEdits(normalized, edits);
  return options.clean ? cleanOutput(output) : output;
}
