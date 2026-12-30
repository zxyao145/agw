import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { NodeView, ViewMutationRecord } from "@tiptap/pm/view";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { CALLOUT_OPTIONS, calloutDefinition } from "../markdown/callout";

// Mixed Callout 的节点视图。The Mixed Callout node view.
export class CalloutView implements NodeView {
  public readonly dom: HTMLElement;
  public readonly contentDOM: HTMLElement;
  private readonly iconRoot: Root;
  private readonly picker: HTMLElement;
  private readonly icon: HTMLElement;
  private readonly select: HTMLSelectElement;
  private node: ProseMirrorNode;

  public constructor(
    node: ProseMirrorNode,
    private readonly editor: Editor,
    private readonly getPos: () => number | undefined,
  ) {
    this.node = node;
    this.dom = document.createElement("div");
    this.dom.className = "callout";
    this.picker = document.createElement("span");
    this.picker.className = "callout-icon-picker";
    this.picker.contentEditable = "false";
    this.icon = document.createElement("span");
    this.icon.className = "callout-icon";
    this.icon.setAttribute("aria-hidden", "true");
    this.iconRoot = createRoot(this.icon);
    this.select = document.createElement("select");
    this.select.className = "callout-type-select";
    this.select.setAttribute("aria-label", "Callout type");
    this.select.title = "Change callout type";
    this.select.contentEditable = "false";
    for (const kind of CALLOUT_OPTIONS) {
      const option = document.createElement("option");
      option.value = kind;
      option.textContent = calloutDefinition(kind).title;
      this.select.append(option);
    }
    this.select.addEventListener("change", () => this.changeType());
    this.picker.append(this.icon, this.select);
    this.contentDOM = document.createElement("div");
    this.contentDOM.className = "callout-content";
    this.dom.append(this.picker, this.contentDOM);
    this.render();
  }

  public update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type) return false;
    const refresh = node.attrs.kind !== this.node.attrs.kind;
    this.node = node;
    if (refresh) this.render();
    return true;
  }

  public stopEvent(event: Event): boolean {
    return this.picker.contains(event.target as Node);
  }

  public ignoreMutation(mutation: ViewMutationRecord): boolean {
    return !this.contentDOM.contains(mutation.target);
  }

  public destroy(): void {
    this.iconRoot.unmount();
  }

  private changeType(): void {
    const position = this.getPos();
    if (position === undefined) throw new Error("The Callout is no longer in the document.");
    this.editor.view.dispatch(
      this.editor.state.tr.setNodeAttribute(position, "kind", this.select.value),
    );
  }

  private render(): void {
    const kind = String(this.node.attrs.kind ?? "note");
    const normalized = kind.toLowerCase();
    const definition = calloutDefinition(kind);
    this.dom.dataset.calloutKind = normalized;
    this.dom.dataset.calloutColor = definition.color;
    this.dom.style.setProperty("--callout-placeholder", JSON.stringify(definition.title));
    if (![...this.select.options].some((option) => option.value === normalized)) {
      const option = document.createElement("option");
      option.value = normalized;
      option.textContent = definition.title;
      this.select.prepend(option);
    }
    this.select.value = normalized;
    this.iconRoot.render(
      createElement(definition.icon, { size: 16, strokeWidth: 2, "aria-hidden": true }),
    );
  }
}
