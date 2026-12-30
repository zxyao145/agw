import type { ExtensionApi } from "@agw/extension-sdk";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Decoration, EditorView, NodeView } from "@tiptap/pm/view";

import { createImageObjectUrl } from "../markdown/image-source";
import { classifyImage } from "../markdown/markdown-links";
import { errorMessage } from "../shared/errors";
import { referenceSource } from "./reference-decorations";

// 图片的 node view（设计 5.7）：显示规则与 Preview 相同。相对路径经 `fs.readFile` 生成 Blob URL，`data:` 地址直接显示，
// 其他地址显示 alt 与 "External image"。引用式图片的地址来自当前文档的定义（引用装饰）。不使用 React。
// The image node view (design section 5.7), with Preview's display rules: relative paths become Blob URLs through
// `fs.readFile`, `data:` addresses show directly, other addresses show the alt text and "External image". A reference
// image's address comes from the document's current definitions (the reference decorations). No React.

/** 显示的内容；`base` 为解析相对地址时所在的文件。What is shown; `base` is the file relative addresses resolve against. */
type Shown = { base: string; src: string | null; alt: string; title: string | null };

/** 图片显示的地址：引用式图片取装饰中解析的地址。The address an image shows; reference images take the resolved one. */
function imageSource(node: ProseMirrorNode, decorations: readonly Decoration[]): string | null {
  if (node.attrs.reference === null) return (node.attrs.src as string | null) ?? "";
  return referenceSource(decorations);
}

export class ImageView implements NodeView {
  public readonly dom: HTMLSpanElement;
  private node: ProseMirrorNode;
  private shown: Shown | null = null;
  private loading: AbortController | null = null;
  private observer?: IntersectionObserver;
  private objectUrl: string | null = null;

  public constructor(
    node: ProseMirrorNode,
    decorations: readonly Decoration[],
    private readonly api: ExtensionApi,
    private readonly fileUri: () => string,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
  ) {
    this.node = node;
    this.dom = document.createElement("span");
    this.dom.className = "edit-image";
    this.show(node, decorations);
  }

  public update(node: ProseMirrorNode, decorations: readonly Decoration[]): boolean {
    if (node.type !== this.node.type) return false;
    const widthChanged = node.attrs.width !== this.node.attrs.width;
    this.node = node;
    if (widthChanged) {
      const image = this.dom.querySelector("img");
      if (image) this.setWidth(image);
    }
    this.show(node, decorations);
    return true;
  }

  public destroy(): void {
    this.release();
  }

  private show(node: ProseMirrorNode, decorations: readonly Decoration[]): void {
    const next: Shown = {
      base: this.fileUri(),
      src: imageSource(node, decorations),
      alt: String(node.attrs.alt ?? ""),
      title: (node.attrs.title as string | null) ?? null,
    };
    if (
      this.shown &&
      this.shown.base === next.base &&
      this.shown.src === next.src &&
      this.shown.alt === next.alt &&
      this.shown.title === next.title
    ) {
      return;
    }
    this.shown = next;
    this.release();
    if (next.src === null) {
      this.placeholder(next, "Missing link definition");
      return;
    }
    const source = classifyImage(next.base, next.src);
    if (source.kind === "data") this.image(source.src, next);
    else if (source.kind === "external") this.placeholder(next, "External image", next.src);
    else this.load(source.uri, next);
  }

  private load(uri: string, shown: Shown): void {
    this.placeholder(shown, "Loading image");
    if (typeof IntersectionObserver === "undefined") return this.fetch(uri, shown);
    this.observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting) || this.shown !== shown) return;
        this.observer?.disconnect();
        this.fetch(uri, shown);
      },
      { rootMargin: "100% 0px" },
    );
    this.observer.observe(this.dom);
  }

  private fetch(uri: string, shown: Shown): void {
    const controller = new AbortController();
    this.loading = controller;
    createImageObjectUrl(this.api.fs, uri, controller.signal).then(
      (url) => {
        // 图片已经换掉或视图已经销毁时直接释放。Revoke at once when the image changed or the view is gone.
        if (controller.signal.aborted) {
          URL.revokeObjectURL(url);
          return;
        }
        this.objectUrl = url;
        this.image(url, shown);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        this.placeholder(shown, "Image unavailable", errorMessage(error));
      },
    );
  }

  private image(src: string, shown: Shown): void {
    const image = document.createElement("img");
    image.src = src;
    image.alt = shown.alt;
    if (shown.title !== null) image.title = shown.title;
    this.setWidth(image);
    const handle = document.createElement("span");
    handle.className = "image-resizer";
    handle.title = "Drag to resize image";
    handle.onpointerdown = (event) => this.resize(event, handle, image);
    handle.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    this.dom.replaceChildren(image, handle);
  }

  private setWidth(image: HTMLImageElement): void {
    if (this.node.attrs.width === null) image.removeAttribute("width");
    else image.width = this.node.attrs.width;
  }

  private resize(event: PointerEvent, handle: HTMLElement, image: HTMLImageElement): void {
    if (event.button !== 0 || !event.isPrimary || !this.view.editable) return;
    event.preventDefault();
    event.stopPropagation();
    const start = image.width;
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("resizing");
    // 拖动时只调整显示宽度，松开时将实际宽度记为一次编辑。
    // Preview in the DOM during the drag and commit the displayed width as one edit on release.
    handle.onpointermove = (move) => {
      if (move.pointerId !== event.pointerId) return;
      image.width = Math.max(Math.min(24, start), Math.round(start + move.clientX - event.clientX));
    };
    const finish = (end: PointerEvent) => {
      if (end.pointerId !== event.pointerId) return;
      handle.onpointermove = handle.onpointerup = handle.onlostpointercapture = null;
      handle.classList.remove("resizing");
      const width = image.width;
      this.setWidth(image);
      if (end.type !== "pointerup" || width === start || !this.view.editable) return;
      const pos = this.getPos();
      if (pos !== undefined) {
        this.view.dispatch(this.view.state.tr.setNodeAttribute(pos, "width", width));
      }
    };
    handle.onpointerup = handle.onlostpointercapture = finish;
  }

  private placeholder(shown: Shown, marker: string, title?: string): void {
    const placeholder = document.createElement("span");
    placeholder.className = "image-placeholder";
    if (title !== undefined) placeholder.title = title;
    if (shown.alt) {
      const alt = document.createElement("span");
      alt.className = "image-placeholder-alt";
      alt.textContent = shown.alt;
      placeholder.append(alt);
    }
    const label = document.createElement("span");
    label.className = "image-placeholder-marker";
    label.textContent = marker;
    placeholder.append(label);
    this.dom.replaceChildren(placeholder);
  }

  private release(): void {
    this.observer?.disconnect();
    this.loading?.abort();
    this.loading = null;
    if (this.objectUrl !== null) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }
}
