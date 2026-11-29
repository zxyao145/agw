const windowsAbsolutePath = /^[a-z]:[/\\]/iu;
const uriScheme = /^[a-z][a-z\d+.-]*:/iu;
const lineAndColumn = /:\d+(?::\d+)?$/u;
const reservedScheme = /^(?:https?|mailto|tel|sms|data|ftp|ftps|ssh|urn|geo|about|javascript):/iu;

export function isChatFileLink(href: string): boolean {
  const path = href.split(/[?#]/u, 1)[0];
  if (!path || reservedScheme.test(path)) return false;
  if (/^file:/iu.test(path) || windowsAbsolutePath.test(path)) return true;
  return !uriScheme.test(path.replace(lineAndColumn, ""));
}

function invalidFileLink(): Error {
  return new Error("Invalid file link.");
}

function fileUrlPath(href: string): string {
  const path = /^file:\/\/(?:localhost)?(\/[\s\S]*)$/iu.exec(href)?.[1];
  if (!path || path.includes("\\") || /\p{Cc}/u.test(path)) throw invalidFileLink();

  const url = new URL(href);
  if (url.protocol !== "file:" || (url.hostname !== "" && url.hostname !== "localhost"))
    throw invalidFileLink();

  // 保留原始路径段以便验证编码。Keep the original path segments for encoding validation.
  return windowsAbsolutePath.test(path.slice(1)) ? path.slice(1) : path;
}

function decodePathSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch (cause) {
    throw new Error("Invalid file link.", { cause });
  }
  if (/[/\\\p{Cc}]/u.test(decoded)) throw invalidFileLink();
  return decoded;
}

export function parseChatFileLink(href: string): { path: string; absolute: boolean } {
  const address = href.split(/[?#]/u, 1)[0];
  const fileUrl = /^file:/iu.test(address);
  const path = (fileUrl ? fileUrlPath(address) : address).replace(lineAndColumn, "");
  if (!path) throw invalidFileLink();

  const absolute =
    fileUrl ||
    path.startsWith("/") ||
    path.startsWith("~/") ||
    path.startsWith("\\\\") ||
    windowsAbsolutePath.test(path);
  return {
    path: path.replace(/[^/\\]+/gu, decodePathSegment),
    absolute,
  };
}
