import type {
  ExtractionResult,
  OutputFormat,
  PackageExtractionResult,
  RenderedFile,
  RenderedOutput,
  RenderOptions,
} from "./types.ts";

function formatExtension(format: OutputFormat): string {
  switch (format) {
    case "text":
      return ".d.ts";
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

export function sanitizePackageFilename(packageName: string, format: OutputFormat): string {
  const withoutAt = packageName.startsWith("@") ? packageName.slice(1) : packageName;
  const sanitized = withoutAt
    .replace(/\//g, "__")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  const base = sanitized.length > 0 ? sanitized : "package";
  return `${base}${formatExtension(format)}`;
}

function renderPackageText(pkg: PackageExtractionResult): string {
  return pkg.files
    .map((file) => {
      const header = `// === ${file.relativePath} ===`;
      return file.content.length > 0 ? `${header}\n${file.content}` : header;
    })
    .join("\n\n");
}

function renderPackageMarkdown(pkg: PackageExtractionResult): string {
  const sections: string[] = [`# ${pkg.packageName}`];
  for (const file of pkg.files) {
    sections.push(`## \`${file.relativePath}\`\n\n\`\`\`ts\n${file.content}\n\`\`\``);
  }
  return sections.join("\n\n");
}

function renderPackageJson(pkg: PackageExtractionResult, scope: ExtractionResult["scope"]): string {
  return JSON.stringify(
    {
      scope,
      package: pkg,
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
          scope: result.scope,
          packages: result.packages,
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
  const ext = formatExtension(format);

  return result.packages.map((pkg) => {
    const baseFilename = sanitizePackageFilename(pkg.packageName, format);
    let filename = baseFilename;
    let counter = 2;
    while (usedFilenames.has(filename)) {
      const stem = baseFilename.slice(0, -ext.length);
      filename = `${stem}-${counter}${ext}`;
      counter += 1;
    }
    usedFilenames.add(filename);

    let content: string;
    switch (format) {
      case "text":
        content = renderPackageText(pkg);
        break;
      case "md":
        content = renderPackageMarkdown(pkg);
        break;
      case "json":
        content = renderPackageJson(pkg, result.scope);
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
