import * as React from "react";
import { CodeDiffViewer, CodeViewer, type CodeDiffTarget } from "@agw/code-view";
import { getApiErrorMessage } from "@agw/api";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@agw/components";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  FoldVertical,
  Minus,
  Plus,
  UnfoldVertical,
} from "lucide-react";
import { toast } from "sonner";

import type { GitDiffResponse, GitDiffScope } from "../../../services/files";
import { CommentSide, type LineComment } from "./types";
import { useLineCommentZones } from "./use-line-comment-zones";
import { useProjectFileScope } from "./project-file-scope";
import { applyDiffAction } from "./git-diff-actions";

/** 两侧的标题，沿用原来的 diff 视图。Side titles, kept from the previous diff view. */
const SIDE_LABELS: Record<GitDiffScope | "all", { original: string; modified: string }> = {
  staged: { original: "HEAD", modified: "Staged" },
  unstaged: { original: "Staged", modified: "Working Tree" },
  all: { original: "Original", modified: "Modified" },
};

const GUTTER_ACTIONS = {
  staged: [{ action: "unstage", label: "Unstage", Icon: Minus, style: "rounded" }],
  unstaged: [
    { action: "discard", label: "Discard", Icon: ArrowRight, style: "rounded-t bg-background/20" },
    { action: "stage", label: "Stage", Icon: Plus, style: "rounded-b" },
  ],
} as const;

interface GitDiffViewProps {
  diff: GitDiffResponse;
  filePath: string;
  scope?: GitDiffScope;
  onRefresh?(): void;
  comments: LineComment[];
  setComments: React.Dispatch<React.SetStateAction<LineComment[]>>;
}

/**
 * Only diff 的内容（设计文档第 7 节）：二进制文件、未改动的文件、只有元信息的 diff，其他情况为左右两栏的 Monaco diff。
 * The Only diff content (design section 7): binary files, unchanged files, metadata-only diffs, and otherwise a
 * side-by-side Monaco diff.
 */
export function GitDiffView({
  diff: source,
  filePath,
  scope,
  comments,
  setComments,
  onRefresh,
}: GitDiffViewProps) {
  const { projectId, directoryId } = useProjectFileScope();
  const [fullFile, setFullFile] = React.useState(false);
  const [staged, setStaged] = React.useState<{ source: GitDiffResponse; diff: GitDiffResponse }>();
  const diff = staged?.source === source ? staged.diff : source;
  const [pending, setPending] = React.useState(false);
  const [confirmation, setConfirmation] = React.useState<{
    diff: GitDiffResponse;
    target: CodeDiffTarget;
  }>();
  const discard = confirmation?.diff === diff ? confirmation.target : undefined;
  async function apply(target: CodeDiffTarget, action: "stage" | "unstage" | "discard") {
    if (!projectId || pending) return;
    setPending(true);
    try {
      const next = await applyDiffAction(projectId, filePath, diff, target, action);
      if (next) setStaged({ source, diff: next });
      else onRefresh?.();
    } catch (error) {
      toast.error(getApiErrorMessage(error));
    } finally {
      setPending(false);
    }
  }
  function renderActions(target: CodeDiffTarget) {
    if (!scope) return null;
    const part = target.selection ? "selected lines" : "hunk";
    return (
      <div
        className="flex w-5 flex-col divide-y divide-background/40 rounded bg-foreground text-background shadow-sm ring-1 ring-background"
        role="group"
        aria-label="Git changes"
      >
        {GUTTER_ACTIONS[scope].map(({ action, label: verb, Icon, style }) => {
          const label = `${verb} ${part}`;
          return (
            <Tooltip key={action}>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn(
                    "size-5 rounded-none p-0 hover:bg-background/35 hover:text-background dark:hover:bg-background/35",
                    style,
                  )}
                  aria-label={label}
                  disabled={pending}
                  onClick={() =>
                    action === "discard"
                      ? setConfirmation({ diff, target })
                      : void apply(target, action)
                  }
                >
                  <Icon className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="left">{label}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    );
  }
  // diff 两侧只读，行号不会随编辑变化。Both diff sides are read-only, so no edit moves lines.
  const originalZones = useLineCommentZones({
    comments,
    setComments,
    filePath,
    side: CommentSide.Original,
    diffScope: scope,
    isDiffView: true,
  }).side;
  const modifiedZones = useLineCommentZones({
    comments,
    setComments,
    filePath,
    side: CommentSide.Modified,
    diffScope: scope,
    isDiffView: true,
  }).side;

  if (diff.isBinary) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-auto p-4 agw-scrollbar">
        <p className="rounded bg-muted/50 p-3 text-sm text-muted-foreground">
          Binary file; its contents are not shown.
        </p>
        <pre aria-label="Git diff" className="whitespace-pre-wrap font-mono text-sm">
          {diff.diff}
        </pre>
      </div>
    );
  }

  if (diff.unchanged && !fullFile && diff === source) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <p className="m-4 mb-2 rounded bg-muted/50 p-3 text-sm text-muted-foreground">
          No changes detected
        </p>
        <div className="min-h-0 flex-1">
          <CodeViewer
            content={{ kind: "text", text: diff.originalContent ?? diff.modifiedContent ?? "" }}
            filePath={filePath}
            ariaLabel={`Unchanged ${filePath}`}
            wordWrap={false}
            {...originalZones}
          />
        </div>
      </div>
    );
  }

  // 两侧文字相同而 diff 不为空：只有文件模式等元信息改动。Equal texts with a non-empty diff: only metadata such as the
  // file mode changed.
  if (!diff.unchanged && diff.originalContent === diff.modifiedContent) {
    return (
      <div className="h-full min-h-0 overflow-auto p-4 agw-scrollbar">
        <pre aria-label="Git diff metadata" className="whitespace-pre-wrap font-mono text-sm">
          {diff.diff}
        </pre>
      </div>
    );
  }

  const labels = SIDE_LABELS[scope ?? "all"];
  const toggleLabel = fullFile ? "Show changes only" : "Show full file";
  const ToggleIcon = fullFile ? FoldVertical : UnfoldVertical;
  return (
    <>
      <CodeDiffViewer
        key={scope ?? "all"}
        filePath={filePath}
        showUnchanged={fullFile || diff.unchanged}
        renderToolbar={(goToDiff) =>
          diff.unchanged ? (
            <span className="truncate text-xs text-muted-foreground">No changes detected</span>
          ) : (
            <div className="flex items-center gap-0.5 text-foreground">
              <Button
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label="Previous hunk"
                title="Previous hunk"
                onClick={() => goToDiff("previous")}
              >
                <ArrowUp className="size-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label="Next hunk"
                title="Next hunk"
                onClick={() => goToDiff("next")}
              >
                <ArrowDown className="size-4" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={toggleLabel}
                aria-pressed={fullFile}
                title={`${toggleLabel} on both sides`}
                className="h-7 shrink-0 gap-1.5 px-2 text-xs text-foreground"
                onClick={() => setFullFile(!fullFile)}
              >
                <ToggleIcon className="size-4" />
                <span className="hidden @min-[260px]:inline">{toggleLabel}</span>
              </Button>
            </div>
          )
        }
        renderDiffActions={
          !diff.unchanged && scope && projectId && !directoryId && onRefresh
            ? renderActions
            : undefined
        }
        original={{
          text: diff.originalContent ?? "",
          label: labels.original,
          present: diff.originalContent !== null,
          ...originalZones,
        }}
        modified={{
          text: diff.modifiedContent ?? "",
          label: labels.modified,
          present: diff.modifiedContent !== null,
          ...modifiedZones,
        }}
      />
      {discard && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirmation(undefined);
          }}
        >
          <AlertDialogContent className="gap-3 p-4">
            <AlertDialogHeader>
              <AlertDialogTitle>
                Discard {discard.selection ? "selected lines" : "hunk"}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                Discard these unstaged changes in {filePath}? This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => void apply(discard, "discard")}
              >
                Discard changes
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}
