import { parseSync } from "oxc-parser";

import type { CommentMode, TransformOptions } from "./types.ts";

interface Span {
  readonly start: number;
  readonly end: number;
  readonly insertSpace: boolean;
}

const TRIPLE_SLASH_REFERENCE_RE = /^\/\/\/\s*<reference\b/;
const STANDALONE_EMPTY_EXPORT_RE = /^[ \t]*export\s*\{\s*\};?[ \t]*(?:\n|$)/gm;
const IDENTIFIER_CHAR_RE = /[A-Za-z0-9_$]/;

function isJsDocComment(raw: string): boolean {
  return raw.startsWith("/**") && raw !== "/**/";
}

function shouldRemoveComment(
  type: "Line" | "Block",
  raw: string,
  comments: CommentMode,
  clean: boolean,
): boolean {
  if (clean && type === "Line" && TRIPLE_SLASH_REFERENCE_RE.test(raw)) {
    return true;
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

function expandSpanToFullLineIfAlone(source: string, start: number, end: number): Span {
  const prevNewline = source.lastIndexOf("\n", start - 1);
  const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
  const nextNewline = source.indexOf("\n", end);
  const lineEnd = nextNewline === -1 ? source.length : nextNewline;

  const before = source.slice(lineStart, start);
  const after = source.slice(end, lineEnd);

  if (isHorizontalWhitespace(before) && isHorizontalWhitespace(after)) {
    const expandedEnd = nextNewline === -1 ? lineEnd : lineEnd + 1;
    return { start: lineStart, end: expandedEnd, insertSpace: false };
  }

  const charBefore = start > 0 ? source[start - 1] : undefined;
  const charAfter = end < source.length ? source[end] : undefined;
  const insertSpace =
    charBefore !== undefined &&
    charAfter !== undefined &&
    IDENTIFIER_CHAR_RE.test(charBefore) &&
    IDENTIFIER_CHAR_RE.test(charAfter);

  return { start, end, insertSpace };
}

function applyRemovals(source: string, spans: readonly Span[]): string {
  if (spans.length === 0) {
    return source;
  }

  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Span[] = [];
  for (const span of sorted) {
    const prev = merged.at(-1);
    if (prev && span.start <= prev.end) {
      merged[merged.length - 1] = {
        start: prev.start,
        end: Math.max(prev.end, span.end),
        insertSpace: prev.insertSpace || span.insertSpace,
      };
    } else {
      merged.push(span);
    }
  }

  let result = "";
  let cursor = 0;
  for (const span of merged) {
    if (span.start > cursor) {
      result += source.slice(cursor, span.start);
    }
    if (span.insertSpace) {
      result += " ";
    }
    cursor = span.end;
  }
  if (cursor < source.length) {
    result += source.slice(cursor);
  }
  return result;
}

export function transformDeclaration(source: string, options: TransformOptions): string {
  const normalized = source.replace(/\r\n/g, "\n");
  const parsed = parseSync("declaration.d.ts", normalized);

  const removals: Span[] = [];
  for (const comment of parsed.comments) {
    const raw = normalized.slice(comment.start, comment.end);
    if (shouldRemoveComment(comment.type, raw, options.comments, options.clean)) {
      removals.push(expandSpanToFullLineIfAlone(normalized, comment.start, comment.end));
    }
  }

  let output = applyRemovals(normalized, removals);

  if (options.clean) {
    output = output.replace(STANDALONE_EMPTY_EXPORT_RE, "");
    output = output.replace(/[ \t]+$/gm, "");
    output = output.replace(/\n{3,}/g, "\n\n");
    output = output.trim();
  }

  return output;
}
