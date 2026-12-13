import * as React from "react";

const tabSelector = "[data-tab-reorder-index]";

function insertionAt(event: React.DragEvent<HTMLElement>, tabCount: number): number | null {
  const { target, currentTarget, clientX } = event;
  if (!(target instanceof Element) || !currentTarget.contains(target)) return null;
  const tab = target.closest<HTMLElement>(tabSelector);
  if (tab && currentTarget.contains(tab)) {
    const index = Number(tab.dataset.tabReorderIndex);
    const { left, width } = tab.getBoundingClientRect();
    return clientX > left + width / 2 ? index + 1 : index;
  }
  for (const next of currentTarget.querySelectorAll<HTMLElement>(tabSelector)) {
    if (clientX < next.getBoundingClientRect().left) return Number(next.dataset.tabReorderIndex);
  }
  return tabCount;
}

export function useHorizontalTabDrag(
  tabIds: readonly string[],
  onMove: (id: string, index: number) => void,
) {
  const draggedId = React.useRef<string | null>(null);
  const [insertionIndex, setInsertionIndex] = React.useState<number | null>(null);

  function end() {
    draggedId.current = null;
    setInsertionIndex(null);
  }
  function start(event: React.DragEvent<HTMLElement>, id: string, index: number) {
    draggedId.current = id;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-agw-tab", id);
    setInsertionIndex(index);
  }
  function over(event: React.DragEvent<HTMLElement>) {
    if (draggedId.current === null) return;
    const index = insertionAt(event, tabIds.length);
    if (index === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setInsertionIndex(index);
  }
  function leave(event: React.DragEvent<HTMLElement>) {
    const { currentTarget, relatedTarget } = event;
    if (relatedTarget instanceof Node && currentTarget.contains(relatedTarget)) return;
    setInsertionIndex(null);
  }
  function drop(event: React.DragEvent<HTMLElement>) {
    const id = draggedId.current;
    if (id === null) return;
    const insertion = insertionAt(event, tabIds.length);
    if (insertion === null) return;
    event.preventDefault();
    const source = tabIds.indexOf(id);
    const destination = insertion > source ? insertion - 1 : insertion;
    end();
    if (source >= 0 && source !== destination) onMove(id, destination);
  }
  return { insertionIndex, start, end, over, leave, drop };
}
