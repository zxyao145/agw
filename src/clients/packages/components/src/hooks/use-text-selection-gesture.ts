"use client";

import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

type RangeBoundaries = Pick<Range, "startContainer" | "startOffset" | "endContainer" | "endOffset">;
type PointerOrigin = Pick<PointerEvent<HTMLElement>, "pointerId" | "clientX" | "clientY">;

interface PointerProgress {
  moved: boolean;
  released: boolean;
}

interface SelectionGesture {
  element: HTMLElement;
  pointerId: number;
  initialRanges: RangeBoundaries[];
  progress: PointerProgress;
  suppressedClick: number | null;
  end: () => void;
}

function getRanges(element: HTMLElement) {
  const selection = element.ownerDocument.getSelection();
  return selection
    ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index))
    : [];
}

function overlapsSelectableText(range: Range, element: HTMLElement) {
  if (range.collapsed) return false;

  const doc = element.ownerDocument;
  const textRange = doc.createRange();
  for (const label of element.querySelectorAll("[data-selectable-text]")) {
    if (!range.intersectsNode(label)) continue;

    const textNodes = doc.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    for (let node = textNodes.nextNode(); node; node = textNodes.nextNode()) {
      textRange.selectNodeContents(node);
      if (
        !textRange.collapsed &&
        range.compareBoundaryPoints(Range.END_TO_START, textRange) < 0 &&
        range.compareBoundaryPoints(Range.START_TO_END, textRange) > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasNewTextSelection({ element, initialRanges }: SelectionGesture) {
  return getRanges(element).some(
    (range) =>
      !initialRanges.some(
        (before) =>
          range.startContainer === before.startContainer &&
          range.startOffset === before.startOffset &&
          range.endContainer === before.endContainer &&
          range.endOffset === before.endOffset,
      ) && overlapsSelectableText(range, element),
  );
}

function trackPointer(
  view: Window & typeof globalThis,
  { pointerId, clientX, clientY }: PointerOrigin,
  progress: PointerProgress,
  onEnd: () => void,
) {
  const listeners = new view.AbortController();
  const options = { capture: true, signal: listeners.signal };
  let expiry: number | undefined;

  function end() {
    onEnd();
    listeners.abort();
    view.clearTimeout(expiry);
  }

  function recordMovement(pointer: globalThis.PointerEvent) {
    if (pointer.pointerId !== pointerId || progress.released) return;
    progress.moved ||= pointer.clientX !== clientX || pointer.clientY !== clientY;
  }

  function releasePointer(pointer: globalThis.PointerEvent) {
    if (pointer.pointerId !== pointerId || progress.released) return;
    recordMovement(pointer);
    progress.released = true;
    // 保留状态供紧接的 click 和 dblclick 使用。Keep state for the ensuing click and dblclick.
    expiry = view.setTimeout(end, 0);
  }

  function cancelPointer(pointer: globalThis.PointerEvent) {
    if (pointer.pointerId === pointerId) end();
  }

  view.addEventListener("pointermove", recordMovement, options);
  view.addEventListener("pointerup", releasePointer, options);
  view.addEventListener("pointercancel", cancelPointer, options);
  view.addEventListener("pointerdown", end, options);
  view.addEventListener("blur", end, { signal: listeners.signal });
  return end;
}

function startSelectionGesture(
  event: PointerEvent<HTMLElement>,
  onEnd: () => void,
): SelectionGesture | null {
  if (!event.isPrimary || event.pointerType !== "mouse" || event.button !== 0) return null;

  const { currentTarget: element, pointerId } = event;
  const view = element.ownerDocument.defaultView;
  if (!view) return null;

  const initialRanges = getRanges(element).map(
    ({ startContainer, startOffset, endContainer, endOffset }) => ({
      startContainer,
      startOffset,
      endContainer,
      endOffset,
    }),
  );
  const progress = { moved: false, released: false };
  return {
    element,
    pointerId,
    initialRanges,
    progress,
    suppressedClick: null,
    end: trackPointer(view, event, progress, onEnd),
  };
}

function consumeSelectionClick(current: SelectionGesture | null, event: MouseEvent<HTMLElement>) {
  const matchesGesture =
    current?.progress.released &&
    current.progress.moved &&
    current.element === event.currentTarget &&
    event.button === 0 &&
    event.detail !== 0;
  if (!matchesGesture) return false;

  if (event.type === "dblclick") {
    const suppressed = current.suppressedClick === event.detail;
    current.end();
    if (suppressed) event.preventDefault();
    return suppressed;
  }

  if (current.suppressedClick !== null) return false;
  const nativeEvent = event.nativeEvent;
  if ("pointerId" in nativeEvent && nativeEvent.pointerId !== current.pointerId) return false;

  if (!hasNewTextSelection(current)) {
    current.end();
    return false;
  }
  current.suppressedClick = event.detail;
  event.preventDefault();
  return true;
}

export function useTextSelectionGesture() {
  const gesture = useRef<SelectionGesture | null>(null);
  useEffect(() => () => gesture.current?.end(), []);

  function onPointerDown(event: PointerEvent<HTMLElement>) {
    gesture.current?.end();
    const current = startSelectionGesture(event, () => {
      if (gesture.current === current) gesture.current = null;
    });
    gesture.current = current;
  }

  const preventSelectionClick = (event: MouseEvent<HTMLElement>) =>
    consumeSelectionClick(gesture.current, event);
  return { pointerHandlers: { onPointerDown }, preventSelectionClick };
}
