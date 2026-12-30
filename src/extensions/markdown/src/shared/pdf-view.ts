import type { ExtensionApi } from "@agw/extension-sdk";
import { AnnotationMode, getDocument, type PDFDocumentLoadingTask } from "pdfjs-dist";
import { EventBus, PDFLinkService, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import "pdfjs-dist/build/pdf.worker.mjs";
import "pdfjs-dist/web/pdf_viewer.css";
import "./pdf-view.css";

import { notifyFailure } from "./errors";

export type PdfViewOptions = {
  api: ExtensionApi;
  bytes: Uint8Array;
  fileName: string;
  fragment: string;
  onError(message: string): void;
};

function startPage(fragment: string): number | null {
  if (!fragment.startsWith("#")) return null;
  const page = Number(new URLSearchParams(fragment.slice(1)).get("page"));
  return Number.isInteger(page) && page > 0 ? page : null;
}

function resourceUrl(path: string): string {
  return new URL(`./pdfjs/${path}/`, document.baseURI).toString();
}

function isElement(target: EventTarget | null): target is Element {
  const ElementType = document.defaultView?.Element;
  return ElementType !== undefined && target instanceof ElementType;
}

/** 页面内的 PDF.js viewer。A PDF.js viewer rendered inside the page. */
export class PdfView {
  public readonly dom: HTMLDivElement;
  private readonly eventBus = new EventBus();
  private readonly linkService: PDFLinkService;
  private readonly viewer: PDFViewer;
  private loadingTask: PDFDocumentLoadingTask | null = null;
  private readonly pageLabel: HTMLSpanElement;
  private readonly previous: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly openExternal: (event: MouseEvent) => void;
  private readonly disposedBy = new AbortController();
  private readonly pageChanging = ({ pageNumber }: { pageNumber: number }) => {
    this.pageLabel.textContent = `${pageNumber} / ${this.viewer.pagesCount}`;
    this.previous.disabled = pageNumber <= 1;
    this.next.disabled = pageNumber >= this.viewer.pagesCount;
  };
  private readonly pagesInit = () => {
    this.viewer.currentScaleValue = "page-width";
    const page = startPage(this.options.fragment);
    if (page !== null) this.viewer.currentPageNumber = Math.min(page, this.viewer.pagesCount);
    this.pageChanging({ pageNumber: this.viewer.currentPageNumber });
  };
  private disposed = false;

  public constructor(private readonly options: PdfViewOptions) {
    this.dom = document.createElement("div");
    this.dom.className = "pdf-view";
    const toolbar = document.createElement("div");
    toolbar.className = "pdf-toolbar";
    const name = document.createElement("span");
    name.className = "pdf-file-name";
    name.textContent = options.fileName;
    this.previous = document.createElement("button");
    this.previous.type = "button";
    this.previous.setAttribute("aria-label", "Previous page");
    this.previous.textContent = "Previous";
    this.previous.disabled = true;
    this.pageLabel = document.createElement("span");
    this.pageLabel.className = "pdf-page-label";
    this.next = document.createElement("button");
    this.next.type = "button";
    this.next.setAttribute("aria-label", "Next page");
    this.next.textContent = "Next";
    this.next.disabled = true;
    toolbar.append(name, this.previous, this.pageLabel, this.next);

    const container = document.createElement("div");
    container.className = "pdf-container";
    const viewerElement = document.createElement("div");
    viewerElement.className = "pdfViewer";
    container.append(viewerElement);
    this.dom.append(toolbar, container);

    this.linkService = new PDFLinkService({ eventBus: this.eventBus });
    const viewerOptions = {
      container,
      viewer: viewerElement,
      eventBus: this.eventBus,
      linkService: this.linkService,
      annotationMode: AnnotationMode.ENABLE,
      textLayerMode: 1,
      abortSignal: this.disposedBy.signal,
    } satisfies ConstructorParameters<typeof PDFViewer>[0] & { abortSignal: AbortSignal };
    this.viewer = new PDFViewer(viewerOptions);
    this.linkService.setViewer(this.viewer);
    this.previous.addEventListener("click", () => {
      this.viewer.currentPageNumber = Math.max(1, this.viewer.currentPageNumber - 1);
    });
    this.next.addEventListener("click", () => {
      this.viewer.currentPageNumber = Math.min(
        this.viewer.pagesCount,
        this.viewer.currentPageNumber + 1,
      );
    });
    this.eventBus.on("pagechanging", this.pageChanging);
    this.eventBus.on("pagesinit", this.pagesInit);
    this.openExternal = (event) => {
      const target = event.target;
      if (!isElement(target)) return;
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (!anchor) return;
      const url = anchor.href;
      if (!/^https?:/iu.test(url)) return;
      event.preventDefault();
      notifyFailure(options.api, options.api.ui.openExternal(url));
    };
    this.dom.addEventListener("click", this.openExternal);
    this.load(options.bytes);
  }

  public destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dom.removeEventListener("click", this.openExternal);
    this.disposedBy.abort();
    this.eventBus.off("pagechanging", this.pageChanging);
    this.eventBus.off("pagesinit", this.pagesInit);
    this.viewer.setDocument(null);
    this.linkService.setDocument(null);
    const task = this.loadingTask;
    this.loadingTask = null;
    if (task !== null) void task.destroy();
    this.dom.replaceChildren();
  }

  private async load(bytes: Uint8Array): Promise<void> {
    const task = getDocument({
      data: bytes as Uint8Array<ArrayBuffer>,
      cMapUrl: resourceUrl("cmaps"),
      cMapPacked: true,
      standardFontDataUrl: resourceUrl("standard_fonts"),
      wasmUrl: resourceUrl("wasm"),
      iccUrl: resourceUrl("iccs"),
      enableXfa: false,
    });
    this.loadingTask = task;
    try {
      const document = await task.promise;
      if (this.disposed) return;
      this.linkService.setDocument(document);
      this.viewer.setDocument(document);
    } catch (error) {
      if (this.disposed) return;
      this.options.onError(
        error instanceof Error && error.name === "PasswordException"
          ? "This PDF is password protected."
          : error instanceof Error
            ? error.message
            : String(error),
      );
    }
  }
}
