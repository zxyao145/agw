import type { ExtensionApi } from "@agw/extension-sdk";

/** 复制文本并通知结果。Copies text and reports the result. */
export function copyText(api: ExtensionApi, value: string, successMessage: string): void {
  void Promise.resolve()
    .then(() => navigator.clipboard.writeText(value))
    .then(() => api.ui.notify({ type: "success", message: successMessage }))
    .catch((caught: unknown) =>
      api.ui.notify({
        type: "error",
        message: `Could not copy text: ${caught instanceof Error ? caught.message : String(caught)}`,
      }),
    );
}
