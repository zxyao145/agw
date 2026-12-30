import type { ExtensionApi } from "@agw/extension-sdk";
import { NodeSelection } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Decoration, EditorView, NodeView } from "@tiptap/pm/view";

import { MediaEmbed } from "../shared/media-embed";
import { referenceSource } from "./reference-decorations";

// 图片语法的 node view 将媒体交给 MediaEmbed，自身处理选中、宽度与引用地址装饰。
// The image-syntax node view delegates media to MediaEmbed and handles selection, width and reference decorations.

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
  private embed: MediaEmbed | null = null;
  private resizeHandle: HTMLSpanElement | null = null;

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
    // 让播放控件与 PDF 文本层处理拖动。Leave drags to media controls and PDF text selection.
    this.dom.addEventListener(
      "pointerdown",
      (event) => {
        const target = event.target;
        if (target instanceof this.dom.ownerDocument.defaultView!.Element) {
          this.dom.draggable = !target.closest("audio, video, button, .pdf-view, .image-resizer");
        }
      },
      true,
    );
    this.show(node, decorations);
  }

  public update(node: ProseMirrorNode, decorations: readonly Decoration[]): boolean {
    if (node.type !== this.node.type) return false;
    const widthChanged = node.attrs.width !== this.node.attrs.width;
    this.node = node;
    if (widthChanged) this.embed?.setWidth(node.attrs.width as number | null);
    this.show(node, decorations);
    return true;
  }

  public stopEvent(event: Event): boolean {
    return this.embed?.dom.contains(event.target as Node) ?? false;
  }

  public ignoreMutation(): boolean {
    return true;
  }

  public destroy(): void {
    this.embed?.destroy();
    this.embed = null;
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
    const options = {
      api: this.api,
      fileUri: next.base,
      src: next.src,
      alt: next.alt,
      title: next.title,
      width: this.node.attrs.width as number | null,
      onClick: (event: MouseEvent) => this.select(event),
    };
    if (this.embed === null) this.embed = new MediaEmbed(options);
    else this.embed.update(options);
    this.renderResizeHandle();
  }

  private renderResizeHandle(): void {
    if (this.resizeHandle === null) {
      const handle = document.createElement("span");
      handle.className = "image-resizer";
      handle.title = "Drag to resize media";
      handle.onpointerdown = (event) => {
        const media = this.embed?.element;
        if (media?.tagName === "IMG" || media?.tagName === "VIDEO") {
          this.resize(event, handle, media as HTMLImageElement | HTMLVideoElement);
        }
      };
      handle.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
      };
      this.resizeHandle = handle;
    }
    this.dom.replaceChildren(this.embed!.dom, this.resizeHandle);
  }

  private select(event: MouseEvent): void {
    const ElementType = document.defaultView?.Element;
    if (ElementType && event.target instanceof ElementType && event.target.closest("button"))
      return;
    const position = this.getPos();
    if (position === undefined) return;
    const selection = NodeSelection.create(this.view.state.doc, position);
    if (!selection.eq(this.view.state.selection)) {
      this.view.dispatch(this.view.state.tr.setSelection(selection));
    }
  }

  private resize(
    event: PointerEvent,
    handle: HTMLElement,
    image: HTMLImageElement | HTMLVideoElement,
  ): void {
    if (event.button !== 0 || !event.isPrimary || !this.view.editable) return;
    event.preventDefault();
    event.stopPropagation();
    const start = image.width;
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("resizing");
    // 拖动时预览宽度，松开时将结果记为一次编辑。Preview width during the drag and commit it once on release.
    handle.onpointermove = (move) => {
      if (move.pointerId !== event.pointerId) return;
      image.width = Math.max(Math.min(24, start), Math.round(start + move.clientX - event.clientX));
    };
    const finish = (end: PointerEvent) => {
      if (end.pointerId !== event.pointerId) return;
      handle.onpointermove = handle.onpointerup = handle.onlostpointercapture = null;
      handle.classList.remove("resizing");
      const width = image.width;
      this.embed?.setWidth(this.node.attrs.width as number | null);
      if (end.type !== "pointerup" || width === start || !this.view.editable) return;
      const pos = this.getPos();
      if (pos !== undefined) {
        this.view.dispatch(this.view.state.tr.setNodeAttribute(pos, "width", width));
      }
    };
    handle.onpointerup = handle.onlostpointercapture = finish;
  }
}
