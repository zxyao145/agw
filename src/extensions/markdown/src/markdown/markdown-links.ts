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
const MEDIA_TYPES = new Map<string, { type: MediaType; mimeType: string }>();
for (const [extension, mimeType] of IMAGE_MIME_TYPES) {
  MEDIA_TYPES.set(extension, { type: "image", mimeType });
}
for (const [extension, type, mimeType] of [
  ["mp3", "audio", "audio/mpeg"],
  ["m4a", "audio", "audio/mp4"],
  ["aac", "audio", "audio/aac"],
  ["wav", "audio", "audio/wav"],
  ["ogg", "audio", "audio/ogg"],
  ["oga", "audio", "audio/ogg"],
  ["opus", "audio", "audio/ogg"],
  ["flac", "audio", "audio/flac"],
  ["mp4", "video", "video/mp4"],
  ["m4v", "video", "video/mp4"],
  ["webm", "video", "video/webm"],
  ["ogv", "video", "video/ogg"],
  ["mov", "video", "video/quicktime"],
  ["pdf", "pdf", "application/pdf"],
] as const) {
  MEDIA_TYPES.set(extension, { type, mimeType });
}

export type LinkTarget =
  | { kind: "anchor"; id: string }
  | { kind: "file"; uri: string }
  | { kind: "external"; url: string }
  | { kind: "ignored" };

export type MediaType = "image" | "audio" | "video" | "pdf";

export type MediaClassification = {
  type: MediaType;
  source: "data" | "file" | "remote" | "blocked";
  address: string;
  fragment: string;
  mimeType: string;
  reason?: "empty" | "http" | "outside" | "protocol" | "data";
};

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

function extensionMediaType(address: string): { type: MediaType; mimeType: string } {
  const pathname = URL.canParse(address, "https://agw.invalid/")
    ? new URL(address, "https://agw.invalid/").pathname
    : address.split(/[?#]/u, 1)[0];
  const name = pathname.split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return (extension ? MEDIA_TYPES.get(extension) : null) ?? { type: "image", mimeType: "" };
}

function mediaTypeFromMime(mimeType: string): { type: MediaType; mimeType: string } | null {
  const mime = mimeType.trim().toLowerCase().split(";", 1)[0];
  if (mime.startsWith("image/")) return { type: "image", mimeType: mime };
  if (mime.startsWith("audio/")) return { type: "audio", mimeType: mime };
  if (mime.startsWith("video/")) return { type: "video", mimeType: mime };
  if (mime === "application/pdf") return { type: "pdf", mimeType: mime };
  return null;
}

/** 按协议、扩展名与 Project 边界分类媒体地址。Classifies a media address by scheme, extension and project boundary. */
export function classifyMedia(fileUri: string, src: string): MediaClassification {
  const fallback = extensionMediaType(src);
  const scheme = schemeOf(src);
  if (src === "") {
    return { ...fallback, source: "blocked", address: src, fragment: "", reason: "empty" };
  }
  if (scheme === "data:") {
    const mime = /^data:([^;,]*)(?:[;,]|$)/iu.exec(src)?.[1] ?? "";
    const type = mediaTypeFromMime(mime);
    return type && type.type !== "pdf"
      ? { ...type, source: "data", address: src, fragment: "" }
      : { ...fallback, source: "blocked", address: src, fragment: "", reason: "data" };
  }
  if (/^https:\/\//iu.test(src) && URL.canParse(src)) {
    const url = new URL(src);
    return {
      ...extensionMediaType(url.pathname),
      source: "remote",
      address: `${url.origin}${url.pathname}${url.search}`,
      fragment: url.hash,
    };
  }
  if (scheme === "http:" && URL.canParse(src)) {
    const url = new URL(src);
    return {
      ...extensionMediaType(url.pathname),
      source: "blocked",
      address: src,
      fragment: url.hash,
      reason: "http",
    };
  }
  if (scheme !== null || src.startsWith("//")) {
    return { ...fallback, source: "blocked", address: src, fragment: "", reason: "protocol" };
  }
  const resolved = resolveRelativeReference(fileUri, src);
  if (!resolved) {
    return { ...fallback, source: "blocked", address: src, fragment: "", reason: "outside" };
  }
  return {
    ...extensionMediaType(resolved.uri),
    source: "file",
    address: resolved.uri,
    fragment: resolved.hash,
  };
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

/** 剪贴板中的受支持媒体文件名。A supported media filename from the clipboard. */
export function clipboardMediaName(file: File): string | null {
  const image = clipboardImageName(file);
  if (image !== null) return image;
  const name = file.name.split(/[\\/]/u).at(-1)!;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const media = MEDIA_TYPES.get(extension);
  if (
    media &&
    media.type !== "image" &&
    (!file.type ||
      file.type.toLowerCase() === "application/octet-stream" ||
      file.type.toLowerCase() === media.mimeType)
  )
    return name;
  for (const [candidate, entry] of MEDIA_TYPES) {
    if (entry.type !== "image" && file.type.toLowerCase() === entry.mimeType)
      return `${(dot > 0 ? name.slice(0, dot) : name) || entry.type}.${candidate}`;
  }
  return null;
}
