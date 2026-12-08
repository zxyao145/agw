import assert from "node:assert/strict";
import type { fireEvent as FireEvent } from "@testing-library/react";

const primaryMouse = { pointerType: "mouse", isPrimary: true, button: 0, clientY: 1 };

function setTextRange(element: HTMLElement, start: number, end?: number) {
  const document = element.ownerDocument;
  const text = element.firstChild;
  assert.ok(text && text.nodeType === Node.TEXT_NODE);
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, end ?? text.textContent?.length ?? 0);
  const selection = document.getSelection();
  assert.ok(selection);
  selection.removeAllRanges();
  selection.addRange(range);
}

export function createPointerSelection(fireEvent: typeof FireEvent) {
  return (element: HTMLElement, text: HTMLElement, pointerId: number, start = 0, end?: number) => {
    const mouse = { ...primaryMouse, pointerId };
    const release = { ...mouse, clientX: 8 };
    const document = element.ownerDocument;

    fireEvent.pointerDown(element, { ...mouse, clientX: 1 });
    fireEvent.pointerMove(document, release);
    setTextRange(text, start, end);
    fireEvent.pointerUp(document, release);
  };
}

export function createPointerClick(fireEvent: typeof FireEvent) {
  return (element: HTMLElement, pointerId: number) => {
    const mouse = { ...primaryMouse, pointerId, clientX: 8 };
    fireEvent.pointerDown(element, mouse);
    fireEvent.pointerUp(element.ownerDocument, mouse);
    fireEvent.click(element, { detail: 1, button: 0 });
  };
}
