import type { PreviewImageType } from "@agw/extension-sdk";

export const EXTENSION_PREVIEW_HOST = "extension-preview";

export const extensionPreviewExtensions: Record<PreviewImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

export function extensionPreviewName(url: URL): string | null {
  if (url.protocol !== "agw:" || url.hostname !== EXTENSION_PREVIEW_HOST) return null;
  const name = url.pathname.slice(1);
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(png|jpg|gif|webp|avif|bmp|svg)$/u.test(
    name,
  )
    ? name
    : null;
}
