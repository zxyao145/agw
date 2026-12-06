export type ConversationRangeSelection = {
  anchorId: string | null;
  selectedIds: ReadonlySet<string>;
};

export function selectConversationRange(
  displayedIds: readonly string[],
  anchorId: string | null,
  targetId: string,
): ConversationRangeSelection {
  const anchorIndex = anchorId === null ? -1 : displayedIds.indexOf(anchorId);
  const targetIndex = displayedIds.indexOf(targetId);
  if (anchorIndex === -1) return { anchorId: targetId, selectedIds: new Set([targetId]) };

  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  return { anchorId, selectedIds: new Set(displayedIds.slice(start, end + 1)) };
}

export function retainDisplayedSelection(
  selection: ConversationRangeSelection,
  displayedIds: readonly string[],
): ConversationRangeSelection {
  const displayed = new Set(displayedIds);
  const anchorId =
    selection.anchorId && displayed.has(selection.anchorId) ? selection.anchorId : null;
  const selectedIds = new Set([...selection.selectedIds].filter((id) => displayed.has(id)));
  return anchorId === selection.anchorId && selectedIds.size === selection.selectedIds.size
    ? selection
    : { anchorId, selectedIds };
}
