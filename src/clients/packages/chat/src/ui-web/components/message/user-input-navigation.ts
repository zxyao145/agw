import type { ConversationRenderItem, PresentedContent } from "@agw/chat-core";
import { isUserTurnMessage } from "@agw/execution-core";
import type { ConversationTurnInputSummary } from "@agw/projects";
import { isNonEmptyGuid } from "@agw/api";

export const USER_INPUT_PREVIEW_MAX_LENGTH = 160;
export const USER_INPUT_NAVIGATION_ACTIVATION_OFFSET = 32;

export type UserInputAnchor = {
  key: string;
  itemIndex: number | null;
  preview: string;
};

type RowMeasurement = {
  start: number;
};

function normalizePreview(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

export function truncateUserInputPreview(
  value: string,
  maxLength = USER_INPUT_PREVIEW_MAX_LENGTH,
): string {
  const normalized = normalizePreview(value);
  if (normalized.length <= maxLength) return normalized;
  // 每个 Unicode 码点最多占两个 UTF-16 单元。Each code point uses at most two UTF-16 units.
  const characters = Array.from(normalized.slice(0, maxLength * 2 + 1));
  if (characters.length <= maxLength) return normalized;
  if (maxLength <= 1) return "…";

  return `${characters
    .slice(0, maxLength - 1)
    .join("")
    .trimEnd()}…`;
}

function getTextPreview(contents: readonly PresentedContent[]): string {
  return normalizePreview(
    contents
      .flatMap((content) => {
        if (content.type === "markdown" || content.type === "reasoning") {
          return [content.markdown];
        }
        if (content.type === "plain" || content.type === "error") {
          return [content.text];
        }
        if (content.type === "plan") {
          return [content.leadingMarkdown, content.markdown, content.trailingMarkdown];
        }
        return [];
      })
      .join(" "),
  );
}

function getAttachmentPreview(contents: readonly PresentedContent[]): string {
  const imageNames = contents
    .filter((content) => content.type === "image")
    .map((content) => content.name)
    .filter((name): name is string => Boolean(name));
  if (imageNames.length > 0) return imageNames.join(", ");
  if (contents.some((content) => content.type === "image")) return "Image input";

  const uri = contents.find((content) => content.type === "uri");
  return uri?.name ?? uri?.uri ?? "User input";
}

export function userInputKey(messageId: string): string {
  return isNonEmptyGuid(messageId) || /^[0-9a-f]{32}$/i.test(messageId)
    ? messageId.replaceAll("-", "").toLowerCase()
    : messageId;
}

export function buildUserInputAnchors(
  items: readonly ConversationRenderItem[],
  inputs: readonly ConversationTurnInputSummary[] = [],
): UserInputAnchor[] {
  const loaded = new Map<string, { itemIndex: number; contents: PresentedContent[] }>();
  items.forEach((item, itemIndex) => {
    if (
      (item.type !== "message" && item.type !== "result" && item.type !== "plan") ||
      !isUserTurnMessage(item.message.source)
    ) {
      return;
    }

    const key = userInputKey(item.message.source.messageId);
    loaded.set(key, { itemIndex, contents: item.message.contents });
  });
  const anchors = inputs.map((input) => {
    const key = userInputKey(input.inputMessageId);
    const itemIndex = loaded.get(key)?.itemIndex ?? null;
    loaded.delete(key);
    return {
      key,
      itemIndex,
      preview: truncateUserInputPreview(input.inputSummary || "User input"),
    };
  });
  for (const [key, { itemIndex, contents }] of loaded) {
    const preview = truncateUserInputPreview(
      getTextPreview(contents) || getAttachmentPreview(contents),
    );
    anchors.push({ key, itemIndex, preview });
  }
  return anchors;
}

export function getUserInputRowIndex(
  anchor: UserInputAnchor | undefined,
  rowOffset: number,
): number | null {
  return anchor?.itemIndex == null ? null : anchor.itemIndex + rowOffset;
}

export function getActiveUserInputMarkerKey(
  anchors: readonly UserInputAnchor[],
  measurements: readonly RowMeasurement[],
  rowOffset: number,
  scrollOffset: number,
  isAtBottom = false,
): string | null {
  if (anchors.length === 0) return null;
  if (isAtBottom) return anchors[anchors.length - 1].key;

  const threshold = Math.max(scrollOffset, 0) + USER_INPUT_NAVIGATION_ACTIVATION_OFFSET;
  let activeKey: string | null = null;
  for (const anchor of anchors) {
    const rowIndex = getUserInputRowIndex(anchor, rowOffset);
    if (rowIndex === null) continue;
    const row = measurements[rowIndex];
    if (!row) continue;
    if (row.start > threshold) return activeKey ?? anchor.key;
    activeKey = anchor.key;
  }
  return activeKey;
}
