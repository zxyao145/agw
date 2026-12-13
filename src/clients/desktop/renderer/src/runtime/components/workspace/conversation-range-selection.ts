import type { ConversationRangeSelection } from "@agw/projects";

export function retainVisibleSelection(
  selection: ConversationRangeSelection,
  visibleIds: readonly string[],
): ConversationRangeSelection {
  const visible = new Set(visibleIds);
  const anchorId =
    selection.anchorId && visible.has(selection.anchorId) ? selection.anchorId : null;
  const selectedIds = new Set([...selection.selectedIds].filter((id) => visible.has(id)));
  return anchorId === selection.anchorId && selectedIds.size === selection.selectedIds.size
    ? selection
    : { anchorId, selectedIds };
}

export function selectConversationRange(
  visibleIds: readonly string[],
  anchorId: string | null,
  targetId: string,
): ConversationRangeSelection {
  const anchor = anchorId === null ? -1 : visibleIds.indexOf(anchorId);
  const target = visibleIds.indexOf(targetId);
  if (anchor === -1) return { anchorId: targetId, selectedIds: new Set([targetId]) };
  return {
    anchorId,
    selectedIds: new Set(visibleIds.slice(Math.min(anchor, target), Math.max(anchor, target) + 1)),
  };
}
