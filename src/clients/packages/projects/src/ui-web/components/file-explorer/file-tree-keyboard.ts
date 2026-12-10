import { useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent } from "react";

const TREE_ITEM = '[role="treeitem"]';

function setTabStop(tree: HTMLElement, item: HTMLElement | null) {
  const previous = tree.querySelector<HTMLElement>(`${TREE_ITEM}[tabindex="0"]`);
  if (previous === item) return;
  if (previous) previous.tabIndex = -1;
  if (item) item.tabIndex = 0;
}

function getDefaultTabStop(tree: HTMLElement) {
  return (
    tree.querySelector<HTMLElement>(`${TREE_ITEM}[aria-selected="true"]`) ??
    tree.querySelector<HTMLElement>(TREE_ITEM)
  );
}

export function useFileTreeKeyboard(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const tree = ref.current;
    if (!enabled || !tree) return;
    const syncTabStop = () => {
      const focused = tree.ownerDocument.activeElement?.closest<HTMLElement>(TREE_ITEM);
      setTabStop(tree, focused && tree.contains(focused) ? focused : getDefaultTabStop(tree));
    };
    syncTabStop();
    const observer = new MutationObserver(syncTabStop);
    observer.observe(tree, { subtree: true, childList: true, attributeFilter: ["aria-selected"] });
    return () => observer.disconnect();
  }, [enabled]);

  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    const item = event.target.closest<HTMLElement>(TREE_ITEM);
    if (item && event.currentTarget.contains(item)) setTabStop(event.currentTarget, item);
  };
  const onBlur = ({ currentTarget, relatedTarget }: FocusEvent<HTMLDivElement>) => {
    if (!currentTarget.contains(relatedTarget)) {
      setTabStop(currentTarget, getDefaultTabStop(currentTarget));
    }
  };

  return enabled ? { ref, onFocus, onBlur } : {};
}

function getVerticalTarget(item: HTMLElement, key: string) {
  const tree = item.closest('[role="tree"]');
  if (!tree) return;
  const items = Array.from(tree.querySelectorAll<HTMLElement>(TREE_ITEM));
  if (key === "Home") return items[0];
  if (key === "End") return items.at(-1);
  return items[items.indexOf(item) + (key === "ArrowDown" ? 1 : -1)];
}

export function handleFileTreeKey(event: KeyboardEvent<HTMLDivElement>, activate: () => void) {
  if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey)
    return;

  const item = event.currentTarget;
  const expanded = item.getAttribute("aria-expanded");
  switch (event.key) {
    case "Enter":
    case " ":
      activate();
      break;
    case "ArrowRight":
      if (expanded === "false") activate();
      else if (expanded === "true") {
        item.querySelector<HTMLElement>(`:scope > [role="group"] > ${TREE_ITEM}`)?.focus();
      }
      break;
    case "ArrowLeft":
      if (expanded === "true") activate();
      else item.parentElement?.closest<HTMLElement>(TREE_ITEM)?.focus();
      break;
    case "ArrowDown":
    case "ArrowUp":
    case "Home":
    case "End":
      getVerticalTarget(item, event.key)?.focus();
      break;
    default:
      return;
  }
  event.preventDefault();
}
