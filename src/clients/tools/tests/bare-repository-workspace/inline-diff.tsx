import { CodeViewAppearanceProvider } from "../../../packages/code-view/src";
import { TooltipProvider } from "../../../packages/components/src/ui-web/shadcn/tooltip";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import {
  getFileDiff,
  type GitDiffResponse,
  type GitDiffScope,
} from "../../../packages/projects-core/src/files";
import { GitDiffView } from "../../../packages/projects/src/ui-web/components/file-explorer/git-diff-view";
import { ProjectFileScopeContext } from "../../../packages/projects/src/ui-web/components/file-explorer/project-file-scope";
import type { LineComment } from "../../../packages/projects/src/ui-web/components/file-explorer/types";
import "../../../packages/projects/browser-tests/fixture/fixture.css";

const container = document.body.appendChild(document.createElement("div"));
container.style.cssText = "position:fixed;inset:0 0 0 320px;background:var(--background)";
document.getElementById("root")!.style.width = "320px";
const root = createRoot(container);

function InlineDiff({
  projectId,
  path,
  scope,
}: {
  projectId: string;
  path: string;
  scope: GitDiffScope;
}) {
  const [comments, setComments] = useState<LineComment[]>([]);
  const [diff, setDiff] = useState<GitDiffResponse>();
  const refresh = () => void getFileDiff(projectId, path, scope).then(setDiff);
  useEffect(refresh, [projectId, path, scope]);
  return (
    <CodeViewAppearanceProvider revision={0}>
      <TooltipProvider>
        <ProjectFileScopeContext.Provider value={{ projectId }}>
          {diff && (
            <GitDiffView
              filePath={path}
              scope={scope}
              diff={diff}
              comments={comments}
              setComments={setComments}
              onRefresh={refresh}
            />
          )}
          <Toaster />
        </ProjectFileScopeContext.Provider>
      </TooltipProvider>
    </CodeViewAppearanceProvider>
  );
}

export function openDiff(projectId: string, uri: string, scope: GitDiffScope) {
  const path = decodeURIComponent(new URL(uri).pathname.split("/workspace/")[1]!);
  root.render(<InlineDiff projectId={projectId} path={path} scope={scope} key={scope + path} />);
}
