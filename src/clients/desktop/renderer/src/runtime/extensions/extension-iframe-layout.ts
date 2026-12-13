import type { ExtensionFrameBounds } from "@desktop/shared/contracts";
import type { WorkspaceMenuAnchor } from "@agw/extension-sdk";

export const EXTENSION_IFRAME_LAYER = "agw-extension-frames";

type FrameClip = { left: number; top: number; right: number; bottom: number };

export function frameClip(bounds: ExtensionFrameBounds, slot: HTMLElement): FrameClip {
  let left = Math.max(0, bounds.x);
  let top = Math.max(0, bounds.y);
  let right = Math.min(window.innerWidth, bounds.x + bounds.width);
  let bottom = Math.min(window.innerHeight, bounds.y + bounds.height);
  for (let parent = slot.parentElement; parent; parent = parent.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    if (overflowX === "visible" && overflowY === "visible") continue;
    const rect = parent.getBoundingClientRect();
    if (overflowX !== "visible") {
      const start = rect.left + parent.clientLeft;
      left = Math.max(left, start);
      right = Math.min(right, start + parent.clientWidth);
    }
    if (overflowY !== "visible") {
      const start = rect.top + parent.clientTop;
      top = Math.max(top, start);
      bottom = Math.min(bottom, start + parent.clientHeight);
    }
  }
  return { left, top, right, bottom };
}

export function setIframeLayout(
  iframe: HTMLIFrameElement,
  bounds: ExtensionFrameBounds,
  slot: HTMLElement | undefined,
) {
  const clip = slot && frameClip(bounds, slot);
  const visible = !!clip && clip.right > clip.left && clip.bottom > clip.top;
  iframe.inert = !visible;
  iframe.tabIndex = visible ? 0 : -1;
  iframe.style.visibility = visible ? "visible" : "hidden";
  iframe.style.pointerEvents = visible ? "auto" : "none";
  if (!visible) return;
  const { x, y, width, height } = bounds;
  iframe.style.left = `${x}px`;
  iframe.style.top = `${y}px`;
  iframe.style.width = `${width}px`;
  iframe.style.height = `${height}px`;
  iframe.style.clipPath = `inset(${clip.top - y}px ${x + width - clip.right}px ${y + height - clip.bottom}px ${clip.left - x}px)`;
}

export function iframeMenuAnchor(
  iframe: HTMLIFrameElement,
  slot: HTMLElement,
  anchor: WorkspaceMenuAnchor,
): WorkspaceMenuAnchor | null {
  if (!iframe.isConnected || iframe.inert || iframe.closest("[inert]")) return null;
  const { x, y, width, height } = iframe.getBoundingClientRect();
  const clip = frameClip({ x, y, width, height }, slot);
  const left = x + anchor.x;
  const top = y + anchor.y;
  if (anchor.kind === "point")
    return left >= clip.left && left <= clip.right && top >= clip.top && top <= clip.bottom
      ? { kind: "point", x: left, y: top }
      : null;
  const right = Math.min(clip.right, left + anchor.width);
  const bottom = Math.min(clip.bottom, top + anchor.height);
  const clippedLeft = Math.max(clip.left, left);
  const clippedTop = Math.max(clip.top, top);
  return right > clippedLeft && bottom > clippedTop
    ? {
        kind: "rect",
        x: clippedLeft,
        y: clippedTop,
        width: right - clippedLeft,
        height: bottom - clippedTop,
      }
    : null;
}
