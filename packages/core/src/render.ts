import type {
  EmitMode,
  ExtractionResult,
  OutputFormat,
  PackageExtractionResult,
  RenderedFile,
  RenderedOutput,
  RenderOptions,
} from "./types.ts";

function formatExtension(format: OutputFormat, emit: EmitMode = "dts"): string {
  switch (format) {
    case "text":
      switch (emit) {
        case "dts":
          return ".d.ts";
        case "skeleton":
          return ".ts";
        default: {
          const _exhaustive: never = emit;
          return _exhaustive;
        }
      }
    case "md":
      return ".md";
    case "json":
      return ".json";
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }
}

export function sanitizePackageFilename(
  packageName: string,
  format: OutputFormat,
  emit: EmitMode = "dts",
): string {
  const withoutAt = packageName.startsWith("@") ? packageName.slice(1) : packageName;
  const sanitized = withoutAt
    .replace(/\//g, "__")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  const base = sanitized.length > 0 ? sanitized : "package";
  return `${base}${formatExtension(format, emit)}`;
}

function renderPackageText(pkg: PackageExtractionResult): string {
  return pkg.files
    .map((file) => {
      const header = `// === ${file.relativePath} ===`;
      return file.content.length > 0 ? `${header}\n${file.content}` : header;
    })
    .join("\n\n");
}

function markdownFenceFor(content: string): string {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "`") {
      current += 1;
      if (current > maxRun) {
        maxRun = current;
      }
    } else {
      current = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function renderPackageMarkdown(pkg: PackageExtractionResult): string {
  if (pkg.files.length === 0) {
    return "";
  }
  const sections: string[] = [`# ${pkg.packageName}`];
  for (const file of pkg.files) {
    const fence = markdownFenceFor(file.content);
    sections.push(`## \`${file.relativePath}\`\n\n${fence}ts\n${file.content}\n${fence}`);
  }
  return sections.join("\n\n");
}

function serializePackageForJson(pkg: PackageExtractionResult) {
  return {
    packageName: pkg.packageName,
    relativeDir: pkg.relativeDir,
    files: pkg.files,
    warnings: pkg.warnings,
    ...(pkg.usage !== undefined ? { usage: pkg.usage } : {}),
  };
}

function renderPackageJson(
  pkg: PackageExtractionResult,
  scope: ExtractionResult["scope"],
  emit: ExtractionResult["emit"],
): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      scope,
      emit,
      package: serializePackageForJson(pkg),
    },
    null,
    2,
  );
}

function renderSingle(result: ExtractionResult, format: OutputFormat): string {
  switch (format) {
    case "text":
      return result.packages
        .map((pkg) => renderPackageText(pkg))
        .filter((chunk) => chunk.length > 0)
        .join("\n\n");
    case "md":
      return result.packages
        .map((pkg) => renderPackageMarkdown(pkg))
        .filter((chunk) => chunk.length > 0)
        .join("\n\n");
    case "json":
      return JSON.stringify(
        {
          schemaVersion: 1,
          scope: result.scope,
          emit: result.emit,
          packages: result.packages.map(serializePackageForJson),
          warnings: result.warnings,
        },
        null,
        2,
      );
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }
}

function renderSplit(result: ExtractionResult, format: OutputFormat): readonly RenderedFile[] {
  const usedFilenames = new Set<string>();
  const ext = formatExtension(format, result.emit);

  return result.packages.map((pkg) => {
    const baseFilename = sanitizePackageFilename(pkg.packageName, format, result.emit);
    let filename = baseFilename;
    let counter = 2;
    while (usedFilenames.has(filename.toLowerCase())) {
      const stem = baseFilename.slice(0, -ext.length);
      filename = `${stem}-${counter}${ext}`;
      counter += 1;
    }
    usedFilenames.add(filename.toLowerCase());

    let content: string;
    switch (format) {
      case "text":
        content = renderPackageText(pkg);
        break;
      case "md":
        content = renderPackageMarkdown(pkg);
        break;
      case "json":
        content = renderPackageJson(pkg, result.scope, result.emit);
        break;
      default: {
        const _exhaustive: never = format;
        content = _exhaustive;
      }
    }

    return {
      filename,
      packageName: pkg.packageName,
      content,
    };
  });
}

export function renderSignatures(result: ExtractionResult, options: RenderOptions): RenderedOutput {
  switch (options.layout) {
    case "single":
      return {
        kind: "single",
        content: renderSingle(result, options.format),
      };
    case "split":
      return {
        kind: "split",
        files: renderSplit(result, options.format),
      };
    default: {
      const _exhaustive: never = options.layout;
      return _exhaustive;
    }
  }
}
