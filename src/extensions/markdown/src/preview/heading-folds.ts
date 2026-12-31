// 每个标题只管理同级或更高级标题之前的内容。A heading ends at its next peer or ancestor.
export class HeadingFolds {
  private article?: HTMLElement;

  constructor(private readonly folded: Set<string>) {}

  apply(article: HTMLElement) {
    this.article = article;
    const present = new Set<string>();
    let hiddenBelow = 7;
    for (const child of article.children) {
      const block = child as HTMLElement;
      const level = /^H[1-6]$/u.test(block.tagName) ? Number(block.tagName[1]) : 0;
      if (level && level <= hiddenBelow) hiddenBelow = 7;
      if (block.hasAttribute("data-footnotes")) hiddenBelow = 7;
      block.hidden = hiddenBelow !== 7;
      if (!level) continue;
      const button = block.querySelector("[data-heading-toggle]");
      if (!button) continue;
      present.add(block.id);
      const collapsed = this.folded.has(block.id);
      button.setAttribute("aria-expanded", String(!collapsed));
      if (collapsed && !block.hidden) hiddenBelow = level;
    }
    for (const id of this.folded) if (!present.has(id)) this.folded.delete(id);
  }

  toggle(id: string) {
    if (!this.folded.delete(id)) this.folded.add(id);
    this.refresh();
  }

  revealElement = (element: Element) => {
    const article = this.article;
    if (!article || !article.contains(element)) return;
    let changed = false;
    let block = element;
    while (block !== article) {
      if (block.tagName === "DETAILS" && !block.hasAttribute("open")) {
        block.setAttribute("open", "");
        changed = true;
      }
      if (block.parentElement === article) break;
      block = block.parentElement!;
    }
    let level = /^H[1-6]$/u.test(block.tagName) ? Number(block.tagName[1]) : 7;
    if (level < 7 && this.folded.delete(block.id)) changed = true;
    if (block.hasAttribute("hidden")) {
      for (let prev = block.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (!/^H[1-6]$/u.test(prev.tagName) || Number(prev.tagName[1]) >= level) continue;
        level = Number(prev.tagName[1]);
        if (this.folded.delete(prev.id)) changed = true;
      }
    }
    if (changed) this.refresh();
  };

  private refresh() {
    if (!this.article) return;
    this.apply(this.article);
    this.article.dispatchEvent(new this.article.ownerDocument.defaultView!.Event("foldchange"));
  }
}
