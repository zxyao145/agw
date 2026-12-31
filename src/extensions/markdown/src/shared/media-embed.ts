import type { ExtensionApi } from "@agw/extension-sdk";

import {
  classifyMedia,
  type MediaClassification,
  type MediaType,
} from "../markdown/markdown-links";
import { errorMessage } from "./errors";
import { loadExternalImages } from "./text-editor-settings";
import { mediaRequestBroker } from "./media-broker";
import type { PdfView } from "./pdf-view";

const MIB = 1024 * 1024;
const AUTO_LOAD_LIMIT = 20 * MIB;
const MAX_LOAD_SIZE = 100 * MIB;

export type MediaEmbedOptions = {
  api: ExtensionApi;
  fileUri: string;
  src: string | null;
  alt?: string;
  title?: string | null;
  width?: number | null;
  onClick?: (event: MouseEvent) => void;
};

type RemoteType = { type: MediaType; mimeType: string };

function nameFor(type: MediaType): string {
  if (type === "image") return "Image";
  if (type === "audio") return "Audio";
  if (type === "video") return "Video";
  return "PDF";
}

function sourceName(address: string): string {
  return decodeURIComponent(
    new URL(address, "https://agw.invalid/").pathname.split("/").at(-1) ?? address,
  );
}

function sizeLabel(bytes: number): string {
  if (bytes < 1024 * MIB) return `${Math.round(bytes / MIB)} MB`;
  return `${(bytes / (1024 * MIB)).toFixed(1)} GB`;
}

function mediaTypeFromResponse(contentType: string | undefined): RemoteType | null {
  if (contentType === undefined) return null;
  const mimeType = contentType.trim().toLowerCase().split(";", 1)[0];
  if (mimeType === "" || mimeType === "application/octet-stream") return null;
  if (mimeType.startsWith("image/")) return { type: "image", mimeType };
  if (mimeType.startsWith("audio/")) return { type: "audio", mimeType };
  if (mimeType.startsWith("video/")) return { type: "video", mimeType };
  if (mimeType === "application/pdf") return { type: "pdf", mimeType };
  throw new Error("The address isn't an image, audio, video or PDF file.");
}

function responseContentType(headers: Record<string, string>): string | undefined {
  return Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
}

function withFragment(url: string, fragment: string): string {
  return fragment === "" ? url : `${url}${fragment}`;
}

function blobUrl(bytes: Uint8Array, mimeType: string): string {
  return URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }));
}

function isElement(target: EventTarget | null): target is Element {
  const ElementType = document.defaultView?.Element;
  return ElementType !== undefined && target instanceof ElementType;
}

/** Markdown 图片节点的媒体 DOM 与读取生命周期。Media DOM and read lifecycle for Markdown image nodes. */
export class MediaEmbed {
  public readonly dom: HTMLSpanElement;
  private options: MediaEmbedOptions;
  private classification: MediaClassification;
  private observer: IntersectionObserver | null = null;
  private loading: AbortController | null = null;
  private objectUrl: string | null = null;
  private pdfView: PdfView | null = null;
  private media: HTMLImageElement | HTMLAudioElement | HTMLVideoElement | null = null;
  private initialized = false;
  private disposed = false;

  public constructor(options: MediaEmbedOptions) {
    this.options = options;
    this.classification = classifyMedia(options.fileUri, options.src ?? "");
    this.dom = document.createElement("span");
    this.dom.className = "media-embed";
    this.dom.addEventListener("click", (event) => {
      if (isElement(event.target) && event.target.closest(".pdfViewer")) return;
      this.options.onClick?.(event);
    });
    this.update(options);
  }

  public get element(): HTMLImageElement | HTMLAudioElement | HTMLVideoElement | null {
    return this.media;
  }

  public update(options: MediaEmbedOptions): void {
    if (this.disposed) throw new Error("The media embed has been destroyed.");
    const changed =
      !this.initialized ||
      options.api !== this.options.api ||
      options.fileUri !== this.options.fileUri ||
      options.src !== this.options.src ||
      options.alt !== this.options.alt ||
      options.title !== this.options.title;
    this.options = options;
    this.initialized = true;
    if (!changed) {
      this.setWidth(options.width ?? null);
      return;
    }
    this.release();
    if (options.src === null) {
      this.classification = classifyMedia(options.fileUri, "");
      this.showPlaceholder("Missing link definition");
      return;
    }
    this.classification = classifyMedia(options.fileUri, options.src);
    this.dom.dataset.mediaType = this.classification.type;
    if (this.classification.source === "blocked") {
      this.showBlocked();
      return;
    }
    if (this.classification.source === "data") {
      if (this.classification.address.length > MAX_LOAD_SIZE) {
        this.showPlaceholder("This file is larger than 100 MiB.");
        return;
      }
      this.showUrl(
        this.classification.address,
        this.classification.type,
        this.classification.fragment,
      );
      return;
    }
    if (this.classification.source === "remote") {
      if (this.classification.type !== "image" || !loadExternalImages()) {
        this.showRemoteLoadButton();
        return;
      }
    }
    this.observe();
  }

  public setWidth(width: number | null): void {
    if (this.media === null) return;
    if (this.media.tagName !== "IMG" && this.media.tagName !== "VIDEO") return;
    if (width === null) this.media.removeAttribute("width");
    else this.media.setAttribute("width", String(width));
  }

  public destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.release();
    this.dom.replaceChildren();
  }

  private release(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.loading?.abort();
    this.loading = null;
    this.pdfView?.destroy();
    this.pdfView = null;
    this.media = null;
    if (this.objectUrl !== null) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }

  private observe(): void {
    this.showPlaceholder(`Loading ${nameFor(this.classification.type).toLowerCase()}`);
    const Observer = this.dom.ownerDocument.defaultView?.IntersectionObserver;
    if (Observer === undefined) {
      void this.load();
      return;
    }
    this.observer = new Observer(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        this.observer?.disconnect();
        this.observer = null;
        void this.load();
      },
      { rootMargin: "100% 0px" },
    );
    this.observer.observe(this.dom);
  }

  private async load(confirmed = false): Promise<void> {
    if (this.loading !== null || this.disposed) return;
    const controller = new AbortController();
    this.loading = controller;
    if (confirmed)
      this.showPlaceholder(`Loading ${nameFor(this.classification.type).toLowerCase()}`);
    try {
      if (this.classification.source === "remote") await this.loadRemote(controller);
      else await this.loadFile(controller, confirmed);
    } catch (error) {
      if (controller.signal.aborted || this.disposed) return;
      this.showPlaceholder(
        `${nameFor(this.classification.type)} unavailable`,
        errorMessage(error),
        this.externalAction(),
      );
    } finally {
      if (this.loading === controller) this.loading = null;
    }
  }

  private async loadFile(controller: AbortController, confirmed: boolean): Promise<void> {
    const { api } = this.options;
    const { address, type, mimeType, fragment } = this.classification;
    if (type !== "image" && !confirmed) {
      const stat = await mediaRequestBroker.run(controller.signal, () => api.fs.stat(address));
      controller.signal.throwIfAborted();
      if (stat.size !== null && stat.size > MAX_LOAD_SIZE) {
        this.showPlaceholder("This file is larger than 100 MiB.");
        return;
      }
      if (stat.size !== null && stat.size > AUTO_LOAD_LIMIT) {
        this.showLoadButton(`Load ${nameFor(type).toLowerCase()} (${sizeLabel(stat.size)})`, () => {
          void this.load(true);
        });
        return;
      }
    }
    const bytes = await mediaRequestBroker.run(controller.signal, () =>
      api.fs.readFile(address, { signal: controller.signal }),
    );
    controller.signal.throwIfAborted();
    await this.showBytes(bytes, mimeType, type, fragment, controller.signal);
  }

  private async loadRemote(controller: AbortController): Promise<void> {
    const response = await mediaRequestBroker.run(controller.signal, () =>
      this.options.api.http.request({
        url: this.classification.address,
        signal: controller.signal,
      }),
    );
    if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
    const responseType = mediaTypeFromResponse(responseContentType(response.headers));
    const resolved = responseType ?? {
      type: this.classification.type,
      mimeType: this.classification.mimeType,
    };
    controller.signal.throwIfAborted();
    await this.showBytes(
      response.body,
      resolved.mimeType,
      resolved.type,
      this.classification.fragment,
      controller.signal,
    );
  }

  private async showBytes(
    bytes: Uint8Array,
    mimeType: string,
    type: MediaType,
    fragment: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.dom.dataset.mediaType = type;
    if (bytes.byteLength > MAX_LOAD_SIZE) {
      this.showPlaceholder("This file is larger than 100 MiB.");
      return;
    }
    if (type === "pdf") {
      const { PdfView } = await import("./pdf-view");
      if (this.disposed || signal.aborted) return;
      this.media = null;
      this.pdfView = new PdfView({
        api: this.options.api,
        bytes,
        fileName: sourceName(this.classification.address),
        fragment,
        onError: (message) =>
          this.showPlaceholder(
            message === "This PDF is password protected." ? message : "PDF unavailable",
            message,
            this.externalAction(),
          ),
      });
      this.dom.replaceChildren(this.pdfView.dom);
      return;
    }
    this.showUrl(blobUrl(bytes, mimeType), type, fragment, true);
  }

  private showUrl(url: string, type: MediaType, fragment: string, revoke = false): void {
    let element: HTMLImageElement | HTMLAudioElement | HTMLVideoElement;
    if (type === "image") {
      const image = document.createElement("img");
      image.alt = this.options.alt ?? "";
      element = image;
    } else if (type === "audio") {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "metadata";
      audio.setAttribute("controlslist", "nodownload");
      element = audio;
    } else if (type === "video") {
      const video = document.createElement("video");
      video.controls = true;
      video.preload = "metadata";
      video.setAttribute("controlslist", "nodownload");
      element = video;
    } else {
      throw new Error("A PDF must be opened by PdfView.");
    }
    if (this.options.title) element.title = this.options.title;
    if (type !== "audio" && this.options.width !== null && this.options.width !== undefined) {
      element.setAttribute("width", String(this.options.width));
    }
    if (type !== "image") {
      element.draggable = false;
      if (this.options.alt) element.setAttribute("aria-label", this.options.alt);
    }
    element.addEventListener("error", () => {
      if (element !== this.media) return;
      this.showPlaceholder(
        "This format isn't supported.",
        `${nameFor(type)} unavailable`,
        this.externalAction(),
      );
    });
    element.src = withFragment(url, fragment);
    this.media = element;
    this.dom.replaceChildren(element);
    if (revoke) this.objectUrl = url;
  }

  private showBlocked(): void {
    const reason = this.classification.reason;
    const message =
      reason === "http"
        ? `Only HTTPS ${this.classification.type === "image" ? "images" : "media"} can be loaded`
        : reason === "outside"
          ? "Media is outside the project."
          : reason === "empty"
            ? "Missing media address"
            : "This media address can't be loaded";
    const actions =
      reason === "http"
        ? [{ label: "Open in browser", run: () => this.openExternal(this.classification.address) }]
        : [];
    this.showPlaceholder(message, undefined, actions);
  }

  private showRemoteLoadButton(): void {
    const host = new URL(this.classification.address).host;
    const type = this.classification.type;
    const label = type === "image" ? `Load image from ${host}` : `Load ${type} from ${host}`;
    this.showPlaceholder("External media", this.classification.address, [
      { label, run: () => void this.load(true) },
      ...this.externalAction(),
    ]);
  }

  private externalAction() {
    const { source, address, fragment } = this.classification;
    return source === "remote"
      ? [{ label: "Open in browser", run: () => this.openExternal(address + fragment) }]
      : [];
  }

  private showLoadButton(label: string, run: () => void): void {
    this.showPlaceholder("Media not loaded", undefined, [{ label, run }]);
  }

  private openExternal(url: string): void {
    void this.options.api.ui.openExternal(url).catch((error: unknown) => {
      if (this.disposed) return;
      this.showPlaceholder(`${nameFor(this.classification.type)} unavailable`, errorMessage(error));
    });
  }

  private showPlaceholder(
    marker: string,
    title?: string,
    actions: Array<{ label: string; run(): void }> = [],
  ): void {
    if (this.disposed) return;
    this.media = null;
    if (this.objectUrl !== null) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    this.pdfView?.destroy();
    this.pdfView = null;
    const placeholder = document.createElement("span");
    placeholder.className = "image-placeholder";
    if (title !== undefined) placeholder.title = title;
    if (this.options.alt) {
      const alt = document.createElement("span");
      alt.className = "image-placeholder-alt";
      alt.textContent = this.options.alt;
      placeholder.append(alt);
    }
    const label = document.createElement("span");
    label.className = "image-placeholder-marker";
    label.textContent = marker;
    placeholder.append(label);
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = action.label;
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        action.run();
      });
      placeholder.append(button);
    }
    this.dom.replaceChildren(placeholder);
  }
}
