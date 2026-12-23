"use client";

import * as React from "react";
import { getApiErrorMessage } from "@agw/api";
import type { ExecutionStatus } from "@agw/chat-runtime";
import {
  Button,
  ContextMenu,
  ContextMenuItem,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
} from "@agw/components";
import { icons, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { StatusDot } from "./execution-status-dot";
import { TabContextMenuContent } from "./tab-context-menu-content";

const projectIcons = new Map<string, LucideIcon>([
  ["folder", icons.Folder],
  ["house", icons.House],
  ["folder-git-2", icons.FolderGit2],
  ["terminal", icons.Terminal],
  ["notebook", icons.Notebook],
  ["layers", icons.Layers],
  ["box", icons.Box],
  ["briefcase", icons.Briefcase],
  ["code", icons.Code],
  ["braces", icons.Braces],
  ["git-branch", icons.GitBranch],
  ["git-pull-request", icons.GitPullRequest],
  ["bug", icons.Bug],
  ["blocks", icons.Blocks],
  ["package", icons.Package],
  ["puzzle", icons.Puzzle],
  ["monitor", icons.Monitor],
  ["laptop", icons.Laptop],
  ["smartphone", icons.Smartphone],
  ["globe", icons.Globe],
  ["cloud", icons.Cloud],
  ["server", icons.Server],
  ["database", icons.Database],
  ["network", icons.Network],
  ["bot", icons.Bot],
  ["brain", icons.Brain],
  ["cpu", icons.Cpu],
  ["workflow", icons.Workflow],
  ["circuit-board", icons.CircuitBoard],
  ["wrench", icons.Wrench],
  ["settings", icons.Settings],
  ["shield", icons.Shield],
  ["book-open", icons.BookOpen],
  ["library", icons.Library],
  ["file-text", icons.FileText],
  ["files", icons.Files],
  ["pencil", icons.Pencil],
  ["graduation-cap", icons.GraduationCap],
  ["languages", icons.Languages],
  ["newspaper", icons.Newspaper],
  ["palette", icons.Palette],
  ["pen-tool", icons.PenTool],
  ["image", icons.Image],
  ["camera", icons.Camera],
  ["film", icons.Film],
  ["music", icons.Music],
  ["gamepad-2", icons.Gamepad2],
  ["shapes", icons.Shapes],
  ["calendar", icons.Calendar],
  ["list-checks", icons.ListChecks],
  ["chart-column", icons.ChartColumn],
  ["users", icons.Users],
  ["messages-square", icons.MessagesSquare],
  ["mail", icons.Mail],
  ["shopping-bag", icons.ShoppingBag],
  ["wallet", icons.Wallet],
  ["rocket", icons.Rocket],
  ["lightbulb", icons.Lightbulb],
  ["star", icons.Star],
  ["heart", icons.Heart],
  ["coffee", icons.Coffee],
  ["leaf", icons.Leaf],
  ["mountain", icons.Mountain],
  ["compass", icons.Compass],
]);

export function ProjectIcon({
  icon,
  builtIn,
  status,
}: {
  icon?: string | null;
  builtIn?: boolean;
  status?: ExecutionStatus;
}) {
  const Icon = projectIcons.get(icon ?? "") ?? (builtIn ? icons.House : icons.Folder);
  return (
    <span className="relative inline-flex shrink-0">
      <Icon className="size-4" strokeWidth={1.75} aria-hidden="true" />
      {status && status !== "idle" ? (
        <span className="absolute -top-0.5 -right-0.5 flex">
          <StatusDot status={status} />
        </span>
      ) : null}
    </span>
  );
}

type ProjectIconMenuProps = {
  name: string;
  icon?: string | null;
  children: React.ReactElement;
  onChange(icon: string | null): Promise<void>;
};

function searchKey(value: string) {
  return value.toLowerCase().replace(/[-_\s]/g, "");
}

export function ProjectIconMenu({ name, icon, children, onChange }: ProjectIconMenuProps) {
  const [open, setOpen] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function select(next: string | null) {
    setSaving(true);
    setError(null);
    try {
      await onChange(next);
      setOpen(false);
    } catch (cause) {
      setError(getApiErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  const query = searchKey(search);
  const matches = open ? [...projectIcons].filter(([id]) => searchKey(id).includes(query)) : [];
  return (
    <>
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <TabContextMenuContent>
          <ContextMenuItem
            onSelect={async () => {
              try {
                await navigator.clipboard.writeText(name);
              } catch {
                toast.error("Unable to copy project name");
              }
            }}
          >
            <icons.Copy />
            Copy Name
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() => {
              setSearch("");
              setError(null);
              setOpen(true);
            }}
          >
            <icons.Shapes />
            Change Icon
          </ContextMenuItem>
        </TabContextMenuContent>
      </ContextMenu>
      <Dialog open={open} onOpenChange={(value) => !saving && setOpen(value)}>
        <DialogContent size="sm" className="gap-3 p-4">
          <DialogHeader>
            <DialogTitle>Change Icon</DialogTitle>
            <DialogDescription className="truncate">{name}</DialogDescription>
          </DialogHeader>
          <Input
            className="h-8"
            aria-label="Search icons"
            placeholder="Search icons…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="agw-scrollbar grid max-h-[50vh] grid-cols-8 justify-items-center gap-1 overflow-y-auto">
            {matches.map(([id, Icon]) => (
              <Button
                key={id}
                type="button"
                variant="ghost"
                size="icon-sm"
                className="cursor-pointer aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-ring focus-visible:ring-inset"
                aria-label={id}
                aria-pressed={id === icon}
                title={id}
                disabled={saving}
                onClick={() => void select(id)}
              >
                <Icon strokeWidth={1.75} />
              </Button>
            ))}
            {!matches.length && (
              <p className="col-span-full py-3 text-sm text-muted-foreground">No matching icons</p>
            )}
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="justify-self-start"
            disabled={saving || !icon}
            onClick={() => void select(null)}
          >
            <icons.RotateCcw />
            Restore default
          </Button>
        </DialogContent>
      </Dialog>
    </>
  );
}
