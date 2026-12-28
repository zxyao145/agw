import { defineView, type ExtensionApi } from "@agw/extension-sdk";
import { createRoot, type Root } from "react-dom/client";

import { TaskPilotApp } from "./taskpilot-app";
import "./styles.css";

let extension: ExtensionApi | null = null;
let root: Root | null = null;

function render(visible: boolean): void {
  if (!extension) return;
  root ??= createRoot(document.getElementById("root")!);
  root.render(<TaskPilotApp extension={extension} visible={visible} />);
}

defineView({
  onLoad(loaded) {
    extension = loaded;
    extension.theme.apply();
    render(false);
  },
  onShow: () => render(true),
  onHide: () => render(false),
  onUnload() {
    root?.unmount();
    root = null;
    extension = null;
  },
});
