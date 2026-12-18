import { RotateCw } from "lucide-react";
import { Button, Label, Switch, cn } from "@agw/components";

export default function ExplorerHeader({
  isLoading,
  loadRootDirectory,
  rootDirectory,
  onlyDiff,
  onOnlyDiffChange,
}: {
  isLoading: boolean;
  loadRootDirectory: () => Promise<void>;
  rootDirectory: string;
  onlyDiff?: boolean;
  onOnlyDiffChange?: (value: boolean) => void;
}) {
  return (
    <div className="agw-file-explorer-header agw-sidebar-header">
      <h3 className="agw-sidebar-title">File Explorer</h3>
      <div className="agw-file-tools agw-toolbar">
        {onOnlyDiffChange && (
          <div className="agw-file-diff-toggle flex items-center gap-2">
            <Switch id="diff-mode" checked={!!onlyDiff} onCheckedChange={onOnlyDiffChange} />
            <Label htmlFor="diff-mode" className="text-sm cursor-pointer">
              Diff
            </Label>
          </div>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="agw-file-refresh cursor-pointer"
          aria-label="Refresh files"
          disabled={isLoading}
          onClick={loadRootDirectory}
        >
          <RotateCw className={cn(isLoading && "animate-spin text-muted-foreground")} />
        </Button>
      </div>
      {rootDirectory && (
        <p className="agw-file-root basis-full truncate text-xs text-muted-foreground">
          {rootDirectory}
        </p>
      )}
    </div>
  );
}
