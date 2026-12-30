import { TableView } from "@tiptap/extension-table";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";

import { setTableWidths } from "./table-commands";

export class EditTableView extends TableView {
  constructor(
    node: ProseMirrorNode,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
  ) {
    super(node, 1, view);
    this.table.classList.toggle("fixed-columns", !!this.table.style.width);
    this.dom.onpointermove = this.hover;
    this.dom.onpointerleave = () => {
      if (this.pointerId === -1) this.showEdge(null);
    };
    this.dom.onpointerdown = (event) => this.resize(event);
  }

  private pointerId = -1;

  override update(node: ProseMirrorNode): boolean {
    // 恢复自动排版时清除 col 上的固定宽度。Clear explicit col widths when returning to automatic layout.
    if (this.table.style.width && !node.firstChild?.firstChild?.attrs.colwidth) {
      this.colgroup.replaceChildren();
    }
    const updated = super.update(node);
    this.table.classList.toggle("fixed-columns", !!this.table.style.width);
    return updated;
  }

  private edge(event: PointerEvent): HTMLTableCellElement | null {
    if (!this.view.editable) return null;
    const cell = (event.target as Element).closest<HTMLTableCellElement>("td, th");
    if (!cell) return null;
    const rect = cell.getBoundingClientRect();
    if (rect.right - event.clientX <= 5) return cell;
    if (event.clientX - rect.left <= 5)
      return cell.previousElementSibling as HTMLTableCellElement | null;
    return null;
  }

  private hover = (event: PointerEvent) => this.showEdge(this.edge(event));

  private showEdge(cell: HTMLTableCellElement | null) {
    this.dom.classList.toggle("column-resize", cell !== null);
    if (cell) {
      const x = cell.getBoundingClientRect().right - this.dom.getBoundingClientRect().left;
      this.dom.style.setProperty("--column-edge", `${x + this.dom.scrollLeft}px`);
    }
  }

  private resize(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || this.pointerId !== -1) return;
    const cell = this.edge(event);
    if (!cell) return;
    event.preventDefault();
    event.stopPropagation();
    this.pointerId = event.pointerId;
    this.dom.setPointerCapture(event.pointerId);
    const node = this.node;
    const column = cell.cellIndex;
    const widths = Array.from(this.table.rows[0].cells, (header, index) =>
      Number(node.firstChild!.child(index).attrs.colwidth?.[0] ?? header.offsetWidth),
    );
    const start = widths[column];
    const minimum = Math.min(start, Math.ceil(parseFloat(getComputedStyle(cell).minWidth)));
    const rest = widths.reduce((sum, width) => sum + width, 0) - start;
    const cols = Array.from(this.colgroup.children) as HTMLTableColElement[];
    // 首次拖动时固定其余列，松开前不修改文档。Freeze the other columns without editing the document until release.
    this.table.classList.add("fixed-columns");
    cols.forEach((col, index) => (col.style.width = `${widths[index]}px`));
    this.dom.onpointermove = (move) => {
      if (move.pointerId !== event.pointerId || this.node !== node) return;
      const delta = Math.round(move.clientX - event.clientX);
      const width = Math.min(999_999, Math.max(minimum, start + delta));
      widths[column] = width;
      cols[column].style.width = `${width}px`;
      this.table.style.width = `${rest + width}px`;
      this.showEdge(cell);
    };
    const finish = (end: PointerEvent) => {
      if (end.pointerId !== event.pointerId) return;
      this.pointerId = -1;
      this.dom.onpointermove = this.hover;
      this.dom.onpointerup = this.dom.onlostpointercapture = null;
      this.showEdge(null);
      this.update(this.node);
      if (end.type !== "pointerup" || widths[column] === start) return;
      if (this.node !== node || !this.view.editable) return;
      const pos = this.getPos();
      if (pos !== undefined) setTableWidths(this.view, pos, widths);
    };
    this.dom.onpointerup = this.dom.onlostpointercapture = finish;
    this.dom.onpointermove(event);
  }
}
