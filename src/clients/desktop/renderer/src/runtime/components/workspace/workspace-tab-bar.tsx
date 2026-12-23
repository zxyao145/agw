"use client";

import * as React from "react";
import {
  Button,
  cn,
  ContextMenu,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@agw/components";
import type { ConversationStatus, ExecutionStatus } from "@agw/chat-runtime";
import {
  resolveProjectFilePath,
  shouldShowFileDiff,
  type ProjectDirectoryOption,
} from "@agw/projects";
import {
  Check,
  Copy,
  CopyX,
  Link2,
  ListX,
  MessageSquarePlus,
  PanelRightClose,
  Pin,
  Plus,
  RotateCw,
  TextSelect,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { fileBaseName } from "../../extensions/file-viewer-patterns";
import type { WorkspaceIcon, WorkspaceView } from "../../extensions/workspace-registry";
import {
  hasVisibleWorkspaceTabs,
  type ChatTab,
  type FileTab,
  type TabGroup,
  type WorkspaceTab,
} from "../../extensions/workspace-tab";
import { StatusDot } from "../execution-status-dot";
import { TabContextMenuContent } from "../tab-context-menu-content";
import { useHorizontalTabDrag } from "../use-horizontal-tab-drag";
import { useHorizontalTabWheel } from "../use-horizontal-tab-wheel";
import { WorkspaceIconView } from "./workspace-icon";

export type WorkspaceTabView = {
  tab: WorkspaceTab;
  title: string;
  /** 同名文件的上级路径或目录名称。The parent path or directory name that distinguishes same-named files. */
  description: string | null;
  tooltip: string;
  filePaths?: { relative: string; absolute(): Promise<string> };
  icon: WorkspaceIcon;
  status: ExecutionStatus | null;
  unsaved: boolean;
  /** 已注册的 extension 视图可以重新加载。A registered extension view can be reloaded. */
  reloadable: boolean;
};

export type TabDescribeContext = {
  projectId: string;
  directories: readonly ProjectDirectoryOption[];
  onlyDiff?: boolean;
  conversationStatuses: ReadonlyMap<string, ConversationStatus | ExecutionStatus>;
  unsavedTabIds: ReadonlySet<string>;
  view(viewId: string): WorkspaceView | undefined;
};

function fileDescription(
  tab: FileTab,
  peers: readonly FileTab[],
  directoryName: string | undefined,
): string | null {
  const others = peers.filter((peer) => peer !== tab);
  if (others.length === 0) return null;
  if (others.some((other) => other.path === tab.path))
    return directoryName ?? tab.directoryId ?? ".";

  const parents = tab.path.split("/").slice(0, -1);
  const otherParents = others.map((other) => other.path.split("/").slice(0, -1));
  for (let count = 2; count < parents.length; count += 1) {
    const suffix = parents.slice(-count).join("/");
    if (!otherParents.some((parent) => parent.slice(-count).join("/") === suffix)) return suffix;
  }
  return parents.join("/") || ".";
}

function groupFilesByName(tabs: readonly WorkspaceTab[]): Map<string, FileTab[]> {
  const filesByName = new Map<string, FileTab[]>();
  for (const tab of tabs) {
    if (tab.kind !== "file") continue;
    const name = fileBaseName(tab.path);
    const peers = filesByName.get(name);
    if (peers) peers.push(tab);
    else filesByName.set(name, [tab]);
  }
  return filesByName;
}

type TabLabel = Pick<WorkspaceTabView, "title" | "tooltip" | "icon"> &
  Partial<Pick<WorkspaceTabView, "description" | "status" | "reloadable" | "filePaths">>;

function describeChat(tab: ChatTab, context: TabDescribeContext): TabLabel {
  const title = tab.conversationId === null ? "New conversation" : (tab.title ?? "Conversation");
  const status = context.conversationStatuses.get(tab.conversationId ?? tab.draftId);
  const active = status === "running" || status === "waiting-approval" || status === "detached";
  return {
    title,
    tooltip: title,
    icon: { kind: "lucide", name: "MessageSquare" },
    status: active ? status : null,
  };
}

function describeFile(
  tab: FileTab,
  context: TabDescribeContext,
  filesByName: ReadonlyMap<string, FileTab[]>,
): TabLabel {
  const title = fileBaseName(tab.path);
  const directory = context.directories.find((item) => item.id === tab.directoryId);
  const directoryName = directory?.name;
  const showDiff = shouldShowFileDiff(
    context.onlyDiff === true || tab.diffScope !== null,
    tab.diffFileView,
  );
  return {
    title,
    description: fileDescription(tab, filesByName.get(title) ?? [], directoryName),
    filePaths: {
      relative: tab.path,
      absolute: () =>
        resolveProjectFilePath(context.projectId, tab.directoryId, tab.path, directory?.path),
    },
    tooltip:
      context.directories.length > 1 && directoryName ? `${directoryName}/${tab.path}` : tab.path,
    icon: { kind: "lucide", name: showDiff ? "GitCompare" : "FileText" },
  };
}

function describeTab(
  tab: WorkspaceTab,
  context: TabDescribeContext,
  filesByName: ReadonlyMap<string, FileTab[]>,
): TabLabel {
  switch (tab.kind) {
    case "chat":
      return describeChat(tab, context);
    case "file":
      return describeFile(tab, context, filesByName);
    case "extension": {
      const registration = context.view(tab.viewId);
      const title = tab.title ?? registration?.title ?? tab.viewId;
      return {
        title,
        tooltip: registration?.extensionName ? `${title} · ${registration.extensionName}` : title,
        icon: registration?.icon ?? { kind: "lucide", name: "Puzzle" },
        reloadable: registration !== undefined,
      };
    }
  }
}

export function describeTabs(group: TabGroup, context: TabDescribeContext): WorkspaceTabView[] {
  if (!hasVisibleWorkspaceTabs(group.tabs)) return [];
  const filesByName = groupFilesByName(group.tabs);
  return group.tabs.map((tab) => ({
    tab,
    description: null,
    status: null,
    reloadable: false,
    unsaved: context.unsavedTabIds.has(tab.id),
    ...describeTab(tab, context, filesByName),
  }));
}

type WorkspaceTabBarProps = {
  tabs: readonly WorkspaceTabView[];
  activeTabId: string | null;
  onActivate(tabId: string): void;
  onPin(tabId: string): void;
  onClose(tabIds: readonly string[]): void;
  onMove(tabId: string, index: number): void;
  onNewConversation(): void;
  /** extension 标签页菜单中的 "Reload view"。"Reload view" in an extension tab's menu. */
  onReloadView(tabId: string): void;
};

function useTabFocus({ tabs, activeTabId, onActivate, onClose }: WorkspaceTabBarProps) {
  const buttons = React.useRef(new Map<string, HTMLButtonElement>());
  const focusAfterActivation = React.useRef<string | null>(null);
  React.useLayoutEffect(() => {
    const button = activeTabId && buttons.current.get(activeTabId);
    if (!button) return;
    if (focusAfterActivation.current === activeTabId) button.focus();
    focusAfterActivation.current = null;
    // 文件操作改变可用宽度时，保持整个标签可见。Keep the whole tab visible when file actions resize the strip.
    const tab = button.parentElement!;
    const observer = new ResizeObserver(() => {
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(tab.parentElement!);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [activeTabId]);

  function keys(event: React.KeyboardEvent, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = (index + tabs.length - 1) % tabs.length;
        break;
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        onActivate(tabs[index].tab.id);
        return;
      case "Delete":
        event.preventDefault();
        onClose([tabs[index].tab.id]);
        return;
      default:
        return;
    }
    event.preventDefault();
    const id = tabs[next].tab.id;
    const button = buttons.current.get(id);
    if (button && getComputedStyle(button.parentElement!).display === "none") {
      // 窄窗口中只有选中的标签能获得焦点。Only the selected tab can receive focus in a narrow workspace.
      focusAfterActivation.current = id;
      onActivate(id);
    } else {
      button?.focus();
    }
  }
  function register(id: string, element: HTMLButtonElement | null) {
    if (element) buttons.current.set(id, element);
    else buttons.current.delete(id);
  }
  return { keys, register };
}

type TabItemProps = {
  bar: WorkspaceTabBarProps;
  view: WorkspaceTabView;
  index: number;
  drag: ReturnType<typeof useHorizontalTabDrag>;
  focus: ReturnType<typeof useTabFocus>;
};

function WorkspaceTabLabel({ bar, view, index, focus }: TabItemProps) {
  const { tab, title, description, unsaved, icon, status } = view;
  const active = bar.activeTabId === tab.id;
  const button = (
    <button
      ref={(element) => focus.register(tab.id, element)}
      type="button"
      role="tab"
      className={cn("agw-workspace-tab-label select-none", tab.preview && "is-preview")}
      id={`workspace-tab-${tab.id}`}
      data-tab-id={tab.id}
      data-tab-kind={tab.kind}
      aria-label={description ? `${title} ${description}` : title}
      aria-selected={active}
      aria-controls={`workspace-tab-panel-${tab.id}`}
      aria-description={unsaved ? "Unsaved changes" : tab.preview ? "Preview" : undefined}
      tabIndex={active || (bar.activeTabId === null && index === 0) ? 0 : -1}
      onClick={() => bar.onActivate(tab.id)}
      onDoubleClick={() => bar.onPin(tab.id)}
      onKeyDown={(event) => focus.keys(event, index)}
    >
      <span className="agw-workspace-tab-icon shrink-0" aria-hidden="true">
        <WorkspaceIconView icon={icon} className="shrink-0" />
      </span>
      <span className="agw-workspace-tab-title" data-title={title}>
        {title}
      </span>
      {description ? (
        <span className="truncate text-xs text-muted-foreground">{description}</span>
      ) : null}
      {status ? <StatusDot status={status} /> : null}
    </button>
  );
  if (tab.kind !== "file") return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6} className="max-w-[90vw] break-all">
        {view.tooltip} · {unsaved ? "Unsaved" : "Saved"}
      </TooltipContent>
    </Tooltip>
  );
}

async function copyTabText(text: string | Promise<string>, label: string) {
  try {
    await navigator.clipboard.writeText(typeof text === "string" ? text : await text);
  } catch {
    toast.error(`Unable to copy ${label}`);
  }
}

function WorkspaceTabMenu({ bar, view, index }: Pick<TabItemProps, "bar" | "view" | "index">) {
  const { tab, filePaths } = view;
  const ids = bar.tabs.map((item) => item.tab.id);
  return (
    <TabContextMenuContent>
      {tab.preview ? (
        <>
          <ContextMenuItem onSelect={() => bar.onPin(tab.id)}>
            <Pin aria-hidden="true" />
            Keep Open
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      ) : null}
      {view.reloadable ? (
        <>
          <ContextMenuItem onSelect={() => bar.onReloadView(tab.id)}>
            <RotateCw aria-hidden="true" />
            Reload view
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      ) : null}
      <ContextMenuItem onSelect={() => copyTabText(view.title, "tab title")}>
        <Copy aria-hidden="true" />
        Copy Title
      </ContextMenuItem>
      {filePaths && (
        <>
          <ContextMenuItem onSelect={() => copyTabText(filePaths.absolute(), "file path")}>
            <Link2 aria-hidden="true" />
            Copy Path
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => copyTabText(filePaths.relative, "relative path")}>
            <TextSelect aria-hidden="true" />
            Copy Relative Path
          </ContextMenuItem>
        </>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => bar.onClose([tab.id])}>
        <X aria-hidden="true" />
        Close
      </ContextMenuItem>
      <ContextMenuItem
        disabled={ids.length === 1}
        onSelect={() => bar.onClose(ids.filter((id) => id !== tab.id))}
      >
        <CopyX aria-hidden="true" />
        Close Others
      </ContextMenuItem>
      <ContextMenuItem
        disabled={index === ids.length - 1}
        onSelect={() => bar.onClose(ids.slice(index + 1))}
      >
        <PanelRightClose aria-hidden="true" />
        Close to the Right
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => bar.onClose(ids)}>
        <ListX aria-hidden="true" />
        Close All
      </ContextMenuItem>
    </TabContextMenuContent>
  );
}

function WorkspaceTabItem(props: TabItemProps) {
  const { bar, view, index, drag } = props;
  const { tab, title, tooltip, unsaved } = view;
  const last = index === bar.tabs.length - 1;
  const close = () => bar.onClose([tab.id]);
  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>
        <div
          className={cn(
            "agw-workspace-tab",
            bar.activeTabId === tab.id && "is-active",
            unsaved && "is-unsaved",
            drag.insertionIndex === index && "insert-before",
            last && drag.insertionIndex === bar.tabs.length && "insert-after",
          )}
          data-tab-reorder-index={index}
          data-tab-kind={tab.kind}
          title={tab.kind === "file" ? undefined : tooltip}
          draggable
          onDragStart={(event) => {
            drag.start(event, tab.id, index);
            if (tab.preview) bar.onPin(tab.id);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            close();
          }}
        >
          <WorkspaceTabLabel {...props} />
          <button
            type="button"
            className="agw-workspace-tab-close"
            aria-label={`Close ${title}`}
            tabIndex={-1}
            onClick={close}
          >
            <X aria-hidden="true" />
            {unsaved ? <span className="agw-workspace-tab-unsaved" aria-hidden="true" /> : null}
          </button>
        </div>
      </ContextMenuTrigger>
      <WorkspaceTabMenu bar={bar} view={view} index={index} />
    </ContextMenu>
  );
}

export function WorkspaceTabBar(props: WorkspaceTabBarProps) {
  const listRef = React.useRef<HTMLDivElement>(null);
  useHorizontalTabWheel(listRef);
  const focus = useTabFocus(props);
  const drag = useHorizontalTabDrag(
    props.tabs.map(({ tab }) => tab.id),
    props.onMove,
  );
  return (
    <div
      className="flex min-w-0 flex-1 items-center self-stretch"
      onDragOver={drag.over}
      onDragLeave={drag.leave}
      onDrop={drag.drop}
      onDragEnd={drag.end}
    >
      <div ref={listRef} className="agw-workspace-tabs" role="tablist" aria-label="Open tabs">
        <TooltipProvider delayDuration={300}>
          {props.tabs.map((view, index) => (
            <WorkspaceTabItem
              key={view.tab.id}
              bar={props}
              view={view}
              index={index}
              drag={drag}
              focus={focus}
            />
          ))}
        </TooltipProvider>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="ml-0.5 size-7 text-muted-foreground hover:text-foreground @max-[475px]/workspace-toolbar:hidden"
        aria-label="New conversation"
        title="New conversation"
        onClick={props.onNewConversation}
      >
        <Plus />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="ml-0.5 hidden size-7 text-muted-foreground hover:text-foreground @max-[475px]/workspace-toolbar:inline-flex"
            aria-label="Switch tabs or start a conversation"
          >
            <Plus />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-w-[90vw]">
          <DropdownMenuItem onSelect={props.onNewConversation}>
            <MessageSquarePlus />
            New Conversation
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {props.tabs.map(({ tab, icon, tooltip, unsaved }) => (
            <DropdownMenuItem key={tab.id} onSelect={() => props.onActivate(tab.id)}>
              <WorkspaceIconView icon={icon} />
              <span className="break-all">{tooltip}</span>
              {unsaved && (
                <span className="agw-workspace-tab-unsaved" aria-label="Unsaved changes" />
              )}
              {tab.id === props.activeTabId && <Check className="ml-auto" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <ContextMenu modal={false}>
        <ContextMenuTrigger className="flex-1 self-stretch" />
        <TabContextMenuContent>
          <ContextMenuItem className="cursor-pointer" onSelect={props.onNewConversation}>
            <MessageSquarePlus aria-hidden="true" />
            New Conversation
          </ContextMenuItem>
        </TabContextMenuContent>
      </ContextMenu>
    </div>
  );
}
