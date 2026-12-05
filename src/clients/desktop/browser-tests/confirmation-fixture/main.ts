/// <reference types="vite/client" />
// 确认页面的测试页：用真实的样式与绘制函数显示 `?view=` 指定的确认内容。
// The confirmation test page: shows the confirmation named by `?view=` with the real styles and renderer.
import "../../src/confirmation/confirmation.css";
import { renderConfirmation } from "../../src/confirmation/confirmation-view";
import type { ConfirmationView } from "../../src/shared/contracts";

const VIEWS: Record<string, ConfirmationView> = {
  "delete-feature": {
    kind: "message",
    origin: {
      kind: "extension",
      extensionId: "019a3c78-3400-70a0-8000-92e2e6c877bd",
      extensionName: "Bare Repository",
    },
    type: "warning",
    message: "Delete agentflow-node-result-handoff?",
    detail:
      "Deletes all worktrees in this feature and removes its directory. Git branches are kept. Commit or stash local changes first.",
    buttons: ["Cancel", "Delete feature"],
    defaultId: 0,
    cancelId: 0,
  },
};

const view = VIEWS[new URLSearchParams(location.search).get("view") ?? ""];
if (view === undefined) throw new Error("Unknown confirmation view.");
renderConfirmation(document.getElementById("confirmation")!, view, () => {}).focus();
