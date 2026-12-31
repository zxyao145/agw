import type { DocumentSession, ExtensionApi, FileViewerFile } from "@agw/extension-sdk";

import type { RecentMarkdown } from "../markdown/recent-markdown";
import { notifyFailure } from "../shared/errors";
import { markdownComponents } from "./markdown-components";
import { renderMarkdown } from "./markdown-pipeline";
import { taskOffsets, toggleTask } from "./task-source";

type Rendered = ReturnType<typeof renderMarkdown>;
export type DocumentState =
  | { status: "loading" }
  | { status: "loaded"; text: string; rendered: Rendered }
  | { status: "error"; error: unknown };

export class PreviewDocument {
  readonly session: DocumentSession;
  private current?: { text: string; rendered: Rendered };
  private offsets?: number[];
  private edits = 0;
  private submitted = "";
  private pending?: Promise<void>;
  private generation = 0;

  constructor(
    private readonly api: ExtensionApi,
    file: FileViewerFile,
    private readonly display: (state: DocumentState) => void,
    recent?: RecentMarkdown<Rendered>,
  ) {
    this.session = api.documents.openText<string>({
      file,
      current: true,
      adapter: {
        load: ({ text, sha256, encoding }) => {
          const render = () => renderMarkdown(text, markdownComponents);
          const rendered = recent
            ? recent.read(file.uri, text, `${sha256}:${encoding}`, render, () => text.length * 10)
            : render();
          this.offsets = undefined;
          this.generation++;
          this.submitted = text;
          this.current = { text, rendered };
          display({ status: "loaded", ...this.current });
        },
        snapshot: () => this.submitted,
        serialize: (text) => text,
        matches: (text) => text === this.submitted,
        version: () => this.edits,
        historyGroup: () => this.edits,
      },
    });
    this.session.onDidChange(() => {
      if (this.session.state === "failed") display({ status: "error", error: this.session.error });
    });
  }

  get canSwitchFile() {
    return this.session.state === "clean" && !this.pending;
  }

  async flushDraft() {
    await this.pending;
    await this.session.flushDraft?.();
  }

  dispose() {
    this.generation++;
    this.session.dispose();
  }

  toggle(index: number) {
    notifyFailure(this.api, this.updateTask(index));
  }

  private async updateTask(index: number) {
    if (!this.current) return;
    const { text, rendered } = this.current;
    this.offsets ??= taskOffsets(text);
    const next = toggleTask(text, rendered, this.offsets, index, (source) =>
      renderMarkdown(source, markdownComponents),
    );
    if (!next) throw new Error("This task can't be updated in Preview. Edit it in Mixed.");

    // 立即显示每次勾选，等上次保存结束后再判断是否可以自动保存。
    // Show each toggle now and check the result of the preceding save before saving again.
    this.current = next;
    this.display({ status: "loaded", ...next });
    const generation = this.generation;
    const submit = async () => {
      if (generation !== this.generation) return;
      const autoSave = this.session.state === "clean";
      this.submitted = next.text;
      this.edits++;
      this.session.edited();
      if (autoSave) await this.session.save();
      else await this.session.flushDraft?.();
    };
    const pending = this.pending ? this.pending.then(submit) : submit();
    this.pending = pending;
    try {
      await pending;
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }
}
