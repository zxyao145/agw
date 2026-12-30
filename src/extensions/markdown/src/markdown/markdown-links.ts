// Markdown 中链接与图片地址的解析与分类。Resolution and classification of link and image addresses in Markdown.

const CLOUD_PROTOCOL = "agw-cloud:";
const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/i;
const EXTERNAL_LINK_SCHEMES = new Set(["http:", "https:"]);
// 宿主解码路径段后，编码的 `/`、`\` 与字面 `\` 会成为目录分隔符。
// After the host decodes path segments, encoded `/` and `\` and a literal `\` become directory separators.
const SEPARATOR_IN_SEGMENT = /%2f|%5c|\\/i;
const IMAGE_MIME_TYPES = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["svg", "image/svg+xml"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
]);

export type LinkTarget =
  | { kind: "anchor"; id: string }
  | { kind: "file"; uri: string }
  | { kind: "external"; url: string }
  | { kind: "ignored" };

export type ImageSource =
  | { kind: "data"; src: string }
  | { kind: "file"; uri: string }
  | { kind: "external" };

function schemeOf(reference: string): string | null {
  return SCHEME_PATTERN.exec(reference)?.[0].toLowerCase() ?? null;
}

/**
 * 解析当前文件的云端 URI，返回它与根目录路径 `/<projectId>/<directoryKey>/`。
 * Parses the current file's cloud URI and returns it with the root path `/<projectId>/<directoryKey>/`.
 */
function parseFileUri(fileUri: string): { url: URL; rootPath: string } {
  const url = new URL(fileUri);
  const [, projectId, directoryKey] = url.pathname.split("/");
  if (url.protocol !== CLOUD_PROTOCOL || !url.host || !projectId || !directoryKey) {
    throw new Error(`Not a cloud file URI: ${fileUri}`);
  }
  return { url, rootPath: `/${projectId}/${directoryKey}/` };
}

/** 文件地址和跳转锚点分开解析。Keep the navigation fragment separate from the file URI. */
function resolveRelativeReference(fileUri: string, reference: string) {
  const { url: base, rootPath } = parseFileUri(fileUri);
  if (schemeOf(reference) !== null || reference.startsWith("//")) return null;
  const resolved = new URL(reference, base);
  if (
    resolved.protocol !== base.protocol ||
    resolved.host !== base.host ||
    !resolved.pathname.startsWith(rootPath) ||
    SEPARATOR_IN_SEGMENT.test(resolved.pathname.slice(rootPath.length))
  ) {
    return null;
  }
  return { uri: `${resolved.protocol}//${resolved.host}${resolved.pathname}`, hash: resolved.hash };
}

/** 读取文件时去掉查询与片段。File reads exclude the query and fragment. */
export function resolveRelativeUri(fileUri: string, reference: string): string | null {
  return resolveRelativeReference(fileUri, reference)?.uri ?? null;
}

/** 分类链接的点击行为。Classifies what clicking a link does. */
export function classifyLink(fileUri: string, href: string): LinkTarget {
  if (href === "") return { kind: "ignored" };
  if (href.startsWith("#")) return { kind: "anchor", id: decodeURIComponent(href.slice(1)) };
  const scheme = schemeOf(href);
  if (scheme !== null) {
    return EXTERNAL_LINK_SCHEMES.has(scheme)
      ? { kind: "external", url: href }
      : { kind: "ignored" };
  }
  const target = resolveRelativeReference(fileUri, href);
  if (!target) return { kind: "ignored" };
  const { uri, hash } = target;
  if (hash && uri === fileUri) return { kind: "anchor", id: decodeURIComponent(hash.slice(1)) };
  return { kind: "file", uri: hash && /\.(?:md|markdown)$/i.test(uri) ? uri + hash : uri };
}

/** 分类图片来源。Classifies an image source. */
export function classifyImage(fileUri: string, src: string): ImageSource {
  const scheme = schemeOf(src);
  if (scheme === "data:") return { kind: "data", src };
  if (scheme !== null || src === "") return { kind: "external" };
  const uri = resolveRelativeUri(fileUri, src);
  return uri === null ? { kind: "external" } : { kind: "file", uri };
}

/** 按扩展名返回图片的 MIME 类型；未知时为 null。Returns the image MIME type by extension, or null when unknown. */
export function imageMimeType(uri: string): string | null {
  const name = new URL(uri).pathname.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return IMAGE_MIME_TYPES.get(name.slice(dot + 1).toLowerCase()) ?? null;
}

/** 剪贴板图片可能只有 MIME 类型。Clipboard images may have only a MIME type. */
export function clipboardImageName(file: File): string | null {
  const name = file.name.split(/[\\/]/u).at(-1)!;
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    const type = IMAGE_MIME_TYPES.get(name.slice(dot + 1).toLowerCase());
    if (type && (!file.type || file.type === type)) return name;
  }
  for (const [extension, type] of IMAGE_MIME_TYPES) {
    if (file.type === type) {
      const stem = dot > 0 ? name.slice(0, dot) : name;
      return `${stem || "image"}.${extension}`;
    }
  }
  return null;
}
