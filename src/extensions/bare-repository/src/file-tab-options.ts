import type { OpenMainViewOptions } from "@agw/extension-sdk";
import { MAX_EXTENSION_TAB_TITLE_LENGTH } from "@agw/extension-sdk/workspace-params";
import type { FileParams } from "./view";

const titleSegments = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function boundedTitle(title: string): string {
  if (title.length <= MAX_EXTENSION_TAB_TITLE_LENGTH) return title;

  let prefix = "";
  for (const { segment } of titleSegments.segment(title)) {
    if (prefix.length + segment.length >= MAX_EXTENSION_TAB_TITLE_LENGTH) break;
    prefix += segment;
  }
  return `${prefix}…`;
}

export async function tabKey(identity: readonly string[]): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(identity)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function repositoryFileTabOptions(
  { repository, ref, path }: FileParams,
  preview: boolean,
): Promise<Required<OpenMainViewOptions>> {
  return {
    key: await tabKey([repository, ref, path]),
    title: boundedTitle(path.slice(path.lastIndexOf("/") + 1)),
    preview,
  };
}
