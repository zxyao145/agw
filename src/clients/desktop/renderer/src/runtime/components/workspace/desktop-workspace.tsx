"use client";

import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { getApiErrorMessage } from "@agw/api";
import { cn, Dialog, DialogContent, DialogTitle } from "@agw/components";
import {
  buildChatHref,
  ChatProjectProvider,
  ColResizeSplit,
  useChatProject,
  useExecutionPlatform,
  type ChatConversationSidebarProps,
  type ChatFilesSidebarProps,
  type ChatMessageActionArgs,
  type ExtensionMenuItem,
} from "@agw/chat";
import { NotificationsLiveSync, useNotificationsUnreadCount } from "@agw/notifications";
import {
  ExplorerClipboardProvider,
  fileViewerFileType,
  type ConversationItemActionArgs,
  type ConversationSummary,
  type ExplorerContextMenuArgs,
} from "@agw/projects";
import type { AgwDesktopBridge } from "@desktop/shared/contracts";
import {
  sameWorkspaceTabScope,
  type WorkspaceTabScope,
} from "@desktop/shared/contracts/workspace-tabs";

import { formatCloudUri } from "../../extensions/cloud-file-system";
import { toContextProject, toContextTarget } from "../../extensions/extension-bridge-broker";
import type { ExtensionHost } from "../../extensions/extension-host";
import { isChatPath, useExtensionRuntime } from "../../extensions/extension-host-provider";
import type { ExtensionLayoutSampler } from "../../extensions/extension-layout-sampler";
import type { HostOverlayTracker } from "../../extensions/host-overlay-tracker";
import { BUILT_IN_VIEWS, sidebarInstanceKey } from "../../extensions/workspace-ids";
import type {
  WorkspaceEntry,
  WorkspaceRegistrySnapshot,
} from "../../extensions/workspace-registry";
import {
  activeViewIdOf,
  hasVisibleWorkspaceTabs,
  type FileTab,
  type TabGroup,
} from "../../extensions/workspace-tab";
import {
  activeTabOf,
  workspaceChatState,
  type WorkspaceTabsSnapshot,
} from "../../extensions/workspace-tabs-store";
import type { ChatSelection, DesktopChatActions } from "./chat-tab-panel";
import { DesktopFloatingChat } from "./desktop-floating-chat";
import { reloadExtensionView } from "./extension-view";
import { ExtensionViewSlot } from "./extension-view-slot";
import { LeftSidebar } from "./left-sidebar";
import { MainWorkspace, type MainWorkspaceProps } from "./main-workspace";
import { Ribbon } from "./ribbon";
import { RepositoryChangeMenu } from "./repository-change-menu";
import { WorkspaceActionMenu } from "./workspace-action-menu";
import { WorkspaceIconView } from "./workspace-icon";

type ChatProjectModel = ReturnType<typeof useChatProject>;
type WorkspaceRuntime = {
  host: ExtensionHost;
  tracker: HostOverlayTracker;
  viewLayout: ExtensionLayoutSampler;
};

const EMPTY_TABS: WorkspaceTabsSnapshot = { scope: null, group: null, error: null };

function useStore<T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot = getSnapshot,
) {
  return React.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

function useWorkspaceHostState(host: ExtensionHost) {
  const layout = useStore(
    host.layout.subscribe,
    host.layout.getSnapshot,
    host.layout.getServerSnapshot,
  );
  const snapshot = useStore(host.subscribe, host.getSnapshot);
  const tabs = useStore(host.tabs.subscribe, host.tabs.getSnapshot);
  return { layout, snapshot, tabs };
}

function useWorkspaceTabGroup(
  host: ExtensionHost,
  tabs: WorkspaceTabsSnapshot,
  serverId: string,
  projectId: string | null,
) {
  const scope = React.useMemo<WorkspaceTabScope | null>(
    () => (projectId ? { serverId, projectId } : null),
    [serverId, projectId],
  );
  React.useEffect(() => host.attachWorkspace(() => isChatPath(window.location.pathname)), [host]);
  React.useEffect(
    () => () => {
      void host.tabs.setScope(null);
    },
    [host],
  );
  React.useEffect(() => {
    void host.tabs.setScope(scope);
  }, [host, scope]);
  const getGroup = React.useCallback(() => {
    const current = host.tabs.getSnapshot();
    return sameWorkspaceTabScope(current.scope, scope) ? current.group : null;
  }, [host, scope]);
  return { currentTabs: sameWorkspaceTabScope(tabs.scope, scope) ? tabs : EMPTY_TABS, getGroup };
}

function usePruneWorkspaceTabs(
  desktopBridge: AgwDesktopBridge | null,
  serverId: string,
  project: ChatProjectModel,
) {
  const { projectsLoaded, projects } = project;
  React.useEffect(() => {
    if (!desktopBridge || !projectsLoaded) return;
    void desktopBridge
      .pruneWorkspaceTabs(
        serverId,
        projects.map(({ id }) => id),
      )
      .catch((error: unknown) => {
        console.error("Unable to prune open tabs.", error);
      });
  }, [desktopBridge, serverId, projectsLoaded, projects]);
}

function useWorkspaceLinks(
  host: ExtensionHost,
  serverId: string,
  selectedProjectId: string | null,
  groupReady: boolean,
) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedProjectId = searchParams.get("projectId");
  const requestedConversationId = searchParams.get("conversationId");
  const notificationId = searchParams.get("notificationId");
  const notificationServerId = searchParams.get("serverId");

  React.useEffect(() => {
    if (!groupReady || !selectedProjectId || !requestedConversationId) return;
    if (requestedProjectId && requestedProjectId !== selectedProjectId) return;
    host.tabs.openConversation(requestedConversationId, { preview: false });
    router.replace(
      buildChatHref("/desktop/chat", { projectId: selectedProjectId, conversationId: null }),
      { scroll: false },
    );
  }, [host, router, groupReady, requestedProjectId, requestedConversationId, selectedProjectId]);

  React.useEffect(() => {
    if (notificationId && notificationServerId === serverId) {
      host.layout.openMainView(BUILT_IN_VIEWS.notifications, { notificationId });
    }
  }, [host, notificationId, notificationServerId, serverId]);
}

function useWorkspaceCommands(host: ExtensionHost, desktopBridge: AgwDesktopBridge | null) {
  React.useEffect(
    () =>
      desktopBridge?.onWorkspaceCommand((command) => {
        if (host.layout.getSnapshot().fullWorkspaceViewId !== null) return;
        const current = host.tabs.getSnapshot().group;
        if (!current || !hasVisibleWorkspaceTabs(current.tabs)) return;
        if (command === "closeTab") {
          if (current.activeTabId) void host.tabs.close([current.activeTabId]);
        } else {
          host.tabs.activateAdjacent(command === "nextTab" ? 1 : -1);
        }
      }),
    [host, desktopBridge],
  );
}

function useFollowActiveFile(project: ChatProjectModel, activeTab: ReturnType<typeof activeTabOf>) {
  const activeFile = activeTab?.kind === "file" ? activeTab : null;
  const followActiveFile = React.useEffectEvent(() => {
    if (activeFile && activeFile.directoryId !== (project.selectedDirectory?.id ?? null)) {
      project.selectDirectory(activeFile.directoryId);
    }
  });
  React.useEffect(() => {
    followActiveFile();
  }, [activeFile?.id, project.selectedProjectId]);
}

function useWorkspaceSelection(
  host: ExtensionHost,
  project: ChatProjectModel,
  serverId: string,
  visibleSessionId: string | null,
) {
  const [chatSelection, setChatSelection] = React.useState<{
    id: string;
    selection: ChatSelection;
  } | null>(null);
  const visibleSelection =
    chatSelection && chatSelection.id === visibleSessionId ? chatSelection.selection : null;
  const connectionKey = useStore(
    React.useCallback((listener) => host.context.onConnectionChanged(listener), [host]),
    () => host.context.connectionKey,
    () => null,
  );
  const target = visibleSelection?.target;
  const conversationId = visibleSelection?.conversationId ?? null;
  const { selectedProject, agents, agentflows } = project;
  // 在文件查看器的 effect 发起首次读取前发布 Project。Publish the project before viewer effects start the first read.
  React.useLayoutEffect(() => {
    if (!connectionKey) return;
    const agent = agents?.find((item) => item.id === target?.id);
    const agentflow = agentflows?.find((item) => item.id === target?.id);
    host.context.setSelection(connectionKey, {
      project: selectedProject ? toContextProject(serverId, selectedProject) : null,
      conversation: conversationId ? { id: conversationId } : null,
      target:
        target?.type === "agent" && agent
          ? toContextTarget("agent", agent)
          : target?.type === "agentflow" && agentflow
            ? toContextTarget("agentflow", agentflow)
            : null,
    });
  }, [host, connectionKey, serverId, selectedProject, conversationId, target, agents, agentflows]);
  return (id: string, selection: ChatSelection) => setChatSelection({ id, selection });
}

function useWorkspaceProjectBindings(
  host: ExtensionHost,
  tracker: HostOverlayTracker,
  project: ChatProjectModel,
) {
  const { selectedProjectId, refreshConversations, notifyFileWritten, isReconnecting } = project;
  React.useEffect(() => {
    const disconnected = new Set<string | null>();
    host.setConversationRefresher((projectId) => {
      if (projectId === selectedProjectId) refreshConversations();
    });
    host.setFileWriteListener(({ projectId, directoryId, path, item }) => {
      if (projectId === selectedProjectId)
        notifyFileWritten(directoryId, path, { kind: "written", item });
    });
    host.setDocumentListener((event) => {
      if (
        event.projectId !== selectedProjectId ||
        event.serverId !== host.context.snapshot().server.id
      )
        return;
      if (event.type === "offline") {
        if (!disconnected.has(event.directoryId)) {
          disconnected.add(event.directoryId);
          toast.warning("File updates disconnected. Checking for changes when files are shown.");
        }
        return;
      }
      if (event.type === "resync") disconnected.delete(event.directoryId);
      if (event.type !== "saved" && event.type !== "ready" && event.type !== "heartbeat")
        notifyFileWritten(event.directoryId, event.path, { kind: event.type });
      const tab = activeTabOf(host.tabs.getSnapshot().group);
      if (
        event.type !== "git" &&
        tab?.kind === "file" &&
        tab.directoryId === event.directoryId &&
        (!event.path || tab.path === event.path || tab.path.startsWith(event.path + "/"))
      ) {
        host.sourceDocuments.get(tab.id)?.refresh();
      }
    });
    return () => {
      host.setConversationRefresher(null);
      host.setFileWriteListener(null);
      host.setDocumentListener(null);
    };
  }, [host, selectedProjectId, refreshConversations, notifyFileWritten]);
  React.useEffect(() => tracker.setObscureAll(isReconnecting), [tracker, isReconnecting]);
}

function useFileViewerDefaults(desktopBridge: AgwDesktopBridge | null) {
  const [fileViewerDefaults, setFileViewerDefaults] = React.useState<
    Readonly<Record<string, string>>
  >({});
  React.useEffect(() => {
    if (!desktopBridge) return;
    let active = true;
    void desktopBridge.getFileViewerDefaults().then((defaults) => {
      if (active) setFileViewerDefaults(defaults);
    });
    return () => {
      active = false;
    };
  }, [desktopBridge]);
  return {
    fileViewerDefaults,
    onSetDefaultFileViewer: desktopBridge
      ? (name: string, id: string | null) => {
          void desktopBridge
            .setFileViewerDefault(fileViewerFileType(name), id)
            .then(setFileViewerDefaults);
        }
      : undefined,
  };
}

function runWorkspaceAction(host: ExtensionHost, entry: WorkspaceEntry, args: unknown): void {
  void host.runAction(entry.extensionId, entry.action, args).catch((error: unknown) => {
    console.error(`Unable to run workspace action ${entry.id}.`, error);
    toast.error(`Unable to run action: ${getApiErrorMessage(error)}`);
  });
}

function toMenuItems<T>(
  host: ExtensionHost,
  entries: readonly WorkspaceEntry[],
  args: (input: T) => unknown,
  beforeAction?: (entry: WorkspaceEntry, input: T) => void,
): ExtensionMenuItem<T>[] {
  return entries.map((entry) => ({
    id: entry.id,
    title: entry.extensionName ? `${entry.title} · ${entry.extensionName}` : entry.title,
    icon: <WorkspaceIconView icon={entry.icon} />,
    onSelect: (input) => {
      beforeAction?.(entry, input);
      runWorkspaceAction(host, entry, args(input));
    },
  }));
}

function createChatActions(
  host: ExtensionHost,
  registry: WorkspaceRegistrySnapshot,
  selectedProjectId: string | null,
) {
  return (id: string | null): DesktopChatActions => ({
    composerActions: toMenuItems<Record<string, never>>(host, registry.composerActions, () => ({
      projectId: selectedProjectId,
      conversationId: id,
    })),
    messageActions: toMenuItems<ChatMessageActionArgs>(
      host,
      registry.messageActions,
      (message) => ({
        projectId: selectedProjectId,
        conversationId: id,
        message: {
          id: message.messageId,
          role: message.role,
          text: message.text,
          turnId: message.turnId,
        },
      }),
    ),
  });
}

type SidebarTabs = {
  host: ExtensionHost;
  entries: readonly WorkspaceEntry[];
  getGroup(): TabGroup | null;
};

function useConversationSidebar({
  host,
  entries,
  getGroup,
  projectId,
  currentConversationId,
}: SidebarTabs & {
  projectId: string | null;
  currentConversationId: string | null;
}): ChatConversationSidebarProps {
  const onConversationsLoaded = React.useCallback(
    (items: readonly ConversationSummary[]) => {
      const current = getGroup();
      if (!current) return;
      const titles = new Map(items.map(({ conversationId: id, title }) => [id, title]));
      for (const tab of current.tabs) {
        if (tab.kind !== "chat" || !tab.conversationId) continue;
        const title = titles.get(tab.conversationId);
        if (title != null && tab.title !== title) host.tabs.setChatTitle(tab.id, title);
      }
    },
    [getGroup, host],
  );
  return {
    currentConversationId,
    onConversationSelect: (item, { pinned }) => {
      if (getGroup()) host.tabs.openConversation(item.conversationId, { preview: !pinned });
    },
    onNewConversation: () => {
      if (getGroup()) host.tabs.openNewConversation();
    },
    onAllConversationsDeleted: () => {
      if (getGroup()) host.tabs.removeConversations("all");
    },
    onConversationDeleted: (id) => {
      if (getGroup()) host.tabs.removeConversations([id]);
    },
    onConversationsLoaded,
    itemActions: toMenuItems<ConversationItemActionArgs>(host, entries, (item) => ({
      projectId,
      conversationId: item.conversationId,
      title: item.title,
    })),
  };
}

function explorerMenuItems(
  host: ExtensionHost,
  entries: readonly WorkspaceEntry[],
  serverId: string,
  projectId: string | null,
) {
  const uri = (item: ExplorerContextMenuArgs) =>
    formatCloudUri({
      serverId,
      projectId: projectId ?? "",
      directoryId: item.directoryId,
      path: item.path,
    });
  return toMenuItems<ExplorerContextMenuArgs>(
    host,
    entries,
    (item) => ({ projectId, uri: uri(item), name: item.name, type: item.type }),
    (entry, item) => {
      if (entry.extensionId)
        host.grantCloudRead(entry.extensionId, uri(item), item.type === "directory");
    },
  );
}

function useFilesSidebar({
  host,
  entries,
  getGroup,
  serverId,
  project,
  activeFile,
  fileViewerDefaults,
}: SidebarTabs & {
  serverId: string;
  project: ChatProjectModel;
  activeFile: FileTab | null;
  fileViewerDefaults: Readonly<Record<string, string>>;
}): ChatFilesSidebarProps {
  const { selectedDirectory, selectedProjectId, onlyDiff } = project;
  const directoryId = selectedDirectory?.id ?? null;
  return {
    selectedFile: activeFile,
    onFileSelected: (path, scope, { pinned }) => {
      if (!getGroup()) return;
      void host.openExplorerFile(
        { directoryId, path, diffScope: scope ?? null },
        pinned,
        onlyDiff,
        fileViewerDefaults,
      );
    },
    onFileDeleted: (path) => {
      if (getGroup()) host.tabs.removeFiles(directoryId, path);
    },
    beforeFileMove: (source, destination) => {
      if (!getGroup()) throw new Error("The project is no longer active.");
      host.checkExplorerMove(directoryId, source, destination);
    },
    onFileMoved: (source, destination) => {
      if (getGroup()) host.tabs.moveFiles(directoryId, source, destination);
    },
    onFileGitScopeChanged: (path, scope) => {
      const group = getGroup();
      if (!group) return;
      const prefix = `${path.replace(/\/+$/u, "")}/`;
      for (const tab of group.tabs) {
        const matches =
          tab.kind === "file" &&
          tab.directoryId === directoryId &&
          (tab.path === path || tab.path.startsWith(prefix));
        if (matches)
          host.tabs.setFileView(tab.id, { diffScope: scope, diffFileView: tab.diffFileView });
      }
    },
    contextMenuItems: React.useMemo(
      () => explorerMenuItems(host, entries, serverId, selectedProjectId),
      [host, entries, serverId, selectedProjectId],
    ),
  };
}

type WorkspaceHostState = ReturnType<typeof useWorkspaceHostState>;

function DesktopWorkspaceSidebar({
  main,
  getGroup,
  serverId,
  registry,
}: {
  main: MainWorkspaceProps;
  getGroup(): TabGroup | null;
  serverId: string;
  registry: WorkspaceRegistrySnapshot;
}) {
  const { host, layout, snapshot, tabs, workspaceLayout } = main;
  const project = useChatProject();
  const activeTab = activeTabOf(tabs.group);
  const sidebarView =
    registry.views.get(workspaceLayout.activeSidebarViewId) ??
    registry.views.get(BUILT_IN_VIEWS.conversations)!;
  const treeDirectory = project.selectedDirectory?.id ?? null;
  const treeProject = project.selectedProjectId;
  React.useEffect(() => {
    const root =
      treeProject && sidebarView.id === BUILT_IN_VIEWS.files
        ? formatCloudUri({ serverId, projectId: treeProject, directoryId: treeDirectory, path: "" })
        : null;
    host.observeDocuments("tree", root);
    return () => host.observeDocuments("tree", null);
  }, [host, serverId, sidebarView.id, treeDirectory, treeProject]);
  const conversation = useConversationSidebar({
    host,
    getGroup,
    entries: registry.conversationActions,
    projectId: project.selectedProjectId,
    currentConversationId: activeTab?.kind === "chat" ? activeTab.conversationId : null,
  });
  const files = useFilesSidebar({
    host,
    getGroup,
    entries: registry.explorerActions,
    serverId,
    project,
    activeFile: activeTab?.kind === "file" ? activeTab : null,
    fileViewerDefaults: main.fileViewerDefaults,
  });
  return (
    <LeftSidebar
      host={host}
      layout={layout}
      snapshot={snapshot}
      view={sidebarView}
      instanceKey={sidebarInstanceKey(sidebarView.id, serverId, treeProject)}
      openRequest={workspaceLayout.openRequests[sidebarView.id]}
      conversation={conversation}
      files={{ ...files, onOpenSource: main.onOpenSource }}
    />
  );
}

function useWorkspaceLayout({
  host,
  tracker,
  viewLayout,
  state,
}: WorkspaceRuntime & { state: WorkspaceHostState }) {
  const { layout, snapshot, tabs } = state;
  const project = useChatProject();
  const { selectedProjectId, isReconnecting } = project;
  const { serverId } = useExecutionPlatform();
  const desktopBridge = typeof window === "undefined" ? null : (window.agwDesktop ?? null);
  const { currentTabs, getGroup } = useWorkspaceTabGroup(host, tabs, serverId, selectedProjectId);
  const { group } = currentTabs;
  const activeTab = activeTabOf(group);
  const floatingOpen = snapshot.floatingChat?.open === true;
  const { session, floatingAllowed } = workspaceChatState(
    group,
    layout.fullWorkspaceViewId,
    floatingOpen,
  );
  React.useEffect(() => {
    if (!floatingAllowed && floatingOpen) host.closeFloatingChat();
  }, [host, floatingAllowed, floatingOpen]);
  const onChatSelection = useWorkspaceSelection(host, project, serverId, session?.id ?? null);
  useWorkspaceLinks(host, serverId, selectedProjectId, group !== null);
  useWorkspaceCommands(host, desktopBridge);
  usePruneWorkspaceTabs(desktopBridge, serverId, project);
  useFollowActiveFile(project, activeTab);
  useWorkspaceProjectBindings(host, tracker, project);
  const visiblePath = activeTab?.kind === "file" && !activeTab.diffScope ? activeTab.path : null;
  const fileDirectory = activeTab?.kind === "file" ? activeTab.directoryId : null;
  React.useEffect(() => {
    if (!selectedProjectId || !visiblePath) return;
    const uri = formatCloudUri({
      serverId,
      projectId: selectedProjectId,
      directoryId: fileDirectory,
      path: visiblePath,
    });
    host.observeDocuments("visible", uri);
    const refresh = () => host.refreshDocument(uri);
    const interval = window.setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      host.observeDocuments("visible", null);
    };
  }, [host, serverId, selectedProjectId, visiblePath, fileDirectory]);
  const fileViewerDefaults = useFileViewerDefaults(desktopBridge);
  const registry = useStore(host.registry.subscribe, host.registry.getSnapshot);
  const [sourceTarget, setSourceTarget] = React.useState<MainWorkspaceProps["sourceTarget"]>();
  const directoryId = project.selectedDirectory?.id ?? null;
  const onOpenSource = React.useCallback(
    (path: string, lineNumber: number) => {
      if (!getGroup()) return;
      host.openExplorerSource(directoryId, path);
      const tab = activeTabOf(getGroup());
      if (tab?.kind !== "file") return;
      const request = {
        tabId: tab.id,
        lineNumber,
        onReveal: () => setSourceTarget((current) => (current === request ? undefined : current)),
      };
      setSourceTarget(request);
    },
    [directoryId, getGroup, host],
  );
  const main: MainWorkspaceProps = {
    host,
    layout: viewLayout,
    snapshot,
    workspaceLayout: layout,
    tabs: currentTabs,
    floatingAllowed,
    ...fileViewerDefaults,
    getChatActions: createChatActions(host, registry, selectedProjectId),
    onChatSelection,
    onOpenSource,
    sourceTarget,
  };
  const activeMainViewId =
    layout.fullWorkspaceViewId ?? (activeTab ? activeViewIdOf(activeTab) : null);
  return {
    main,
    getGroup,
    registry,
    selectedProjectId,
    serverId,
    desktopBridge,
    isReconnecting,
    activeMainViewId,
    floatingVisible: floatingAllowed && floatingOpen,
  };
}

function DesktopWorkspaceLayout(props: WorkspaceRuntime & { state: WorkspaceHostState }) {
  const {
    main,
    getGroup,
    registry,
    selectedProjectId,
    serverId,
    desktopBridge,
    isReconnecting,
    activeMainViewId,
    floatingVisible,
  } = useWorkspaceLayout(props);
  const { scope, group } = main.tabs;
  const floatingChat = group?.floatingChat;
  const { sidebarVisible, activeSidebarViewId } = props.state.layout;
  const unreadNotificationCount = useNotificationsUnreadCount();
  const [boundary, setBoundary] = React.useState<HTMLDivElement | null>(null);
  const menu = props.state.snapshot.workspaceMenu;
  const dialog = props.state.snapshot.workspaceDialog;
  const iframeDialog = props.state.snapshot.iframeDialog;
  const dialogReady = !!iframeDialog && dialog?.frameId === iframeDialog.frameId && !isReconnecting;
  const host = props.host;
  React.useLayoutEffect(() => {
    if (dialogReady && iframeDialog) host.focusIframe(iframeDialog.frameId);
  }, [dialogReady, iframeDialog?.frameId, host]);
  React.useEffect(() => {
    if (isReconnecting && menu) props.host.closeWorkspaceMenu(menu.id);
  }, [isReconnecting, menu, props.host]);
  React.useEffect(() => {
    if (isReconnecting && (dialog || iframeDialog)) props.host.dismissWorkspaceDialog();
  }, [isReconnecting, dialog, iframeDialog, props.host]);
  return (
    <div
      ref={setBoundary}
      className="agw-workspace-layout relative flex h-full min-h-0 w-full"
      inert={isReconnecting}
      aria-hidden={isReconnecting}
    >
      <NotificationsLiveSync desktopBridge={desktopBridge} serverId={serverId} />
      <div className="contents" inert={dialog !== null}>
        <Ribbon
          entries={registry.ribbon}
          sidebarVisible={sidebarVisible}
          activeSidebarViewId={activeSidebarViewId}
          activeMainViewId={activeMainViewId}
          unreadNotificationCount={unreadNotificationCount}
          onSelect={(entry) => runWorkspaceAction(props.host, entry, {})}
          onReloadSidebarView={(viewId) => {
            const view = registry.views.get(viewId);
            if (view)
              void reloadExtensionView(
                props.host,
                view,
                sidebarInstanceKey(viewId, serverId, selectedProjectId),
              );
          }}
        />
        <ColResizeSplit>
          {sidebarVisible ? (
            <ColResizeSplit.Left defaultPanelWidth={320}>
              <DesktopWorkspaceSidebar
                main={main}
                getGroup={getGroup}
                serverId={serverId}
                registry={registry}
              />
            </ColResizeSplit.Left>
          ) : null}
          <ColResizeSplit.Right>
            <MainWorkspace {...main} />
          </ColResizeSplit.Right>
        </ColResizeSplit>
      </div>
      {selectedProjectId && boundary && !isReconnecting && (
        <RepositoryChangeMenu
          key={JSON.stringify([serverId, selectedProjectId])}
          host={host}
          projectId={selectedProjectId}
          menu={menu?.change ? menu : null}
          boundary={boundary}
          getGroup={getGroup}
        />
      )}
      {menu && !menu.change && boundary && !isReconnecting && (
        <WorkspaceActionMenu
          key={menu.id}
          anchor={menu.anchor}
          items={menu.items}
          boundary={boundary}
          onClose={(selection, restoreFocus) =>
            props.host.closeWorkspaceMenu(menu.id, selection, restoreFocus)
          }
        />
      )}
      {dialog && !iframeDialog && !isReconnecting && (
        <div className="agw-workspace-dialog absolute inset-0 z-50 flex" data-workspace-dialog>
          <ExtensionViewSlot
            key={dialog.frameId}
            host={props.host}
            layout={props.viewLayout}
            frameId={dialog.frameId}
            snapshot={dialog.snapshot}
            className="bg-transparent"
          />
        </div>
      )}
      {iframeDialog && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) host.cancelIframeDialog(iframeDialog.frameId);
          }}
        >
          <DialogContent
            size="fullscreen"
            showCloseButton={false}
            data-workspace-dialog
            aria-describedby={undefined}
            className={cn(
              "agw-workspace-dialog rounded-none bg-transparent p-0",
              !dialogReady && "invisible",
            )}
            overlayClassName={dialogReady ? undefined : "invisible"}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <DialogTitle className="sr-only">{iframeDialog.title}</DialogTitle>
            <div
              className="min-h-0 flex-1"
              ref={(element) => host.attachIframeDialog(iframeDialog.frameId, element)}
            />
          </DialogContent>
        </Dialog>
      )}
      {scope && floatingChat ? (
        <DesktopFloatingChat
          key={JSON.stringify([scope.serverId, scope.projectId])}
          host={main.host}
          snapshot={main.snapshot}
          floatingChat={floatingChat}
          visible={floatingVisible && dialog === null}
          {...main.getChatActions(floatingChat.conversationId)}
          onSelectionChange={(selection) => main.onChatSelection(floatingChat.draftId, selection)}
        />
      ) : null}
    </div>
  );
}

function DesktopWorkspaceProvider(props: WorkspaceRuntime) {
  const state = useWorkspaceHostState(props.host);
  const { tabs, layout, snapshot } = state;
  const { serverId } = useExecutionPlatform();
  const projectId = useSearchParams().get("projectId") ?? tabs.scope?.projectId;
  const group =
    projectId && sameWorkspaceTabScope(tabs.scope, { serverId, projectId }) ? tabs.group : null;
  const { session } = workspaceChatState(
    group,
    layout.fullWorkspaceViewId,
    snapshot.floatingChat?.open === true,
  );
  return (
    <ChatProjectProvider
      routeBasePath="/desktop/chat"
      activeConversationId={session?.conversationId ?? null}
    >
      <ExplorerClipboardProvider serverId={serverId}>
        <DesktopWorkspaceLayout {...props} state={state} />
      </ExplorerClipboardProvider>
    </ChatProjectProvider>
  );
}

/** Desktop 的三区布局。The Desktop three-region workspace. */
export function DesktopWorkspace() {
  const runtime = useExtensionRuntime();
  if (!runtime) throw new Error("DesktopWorkspace requires the extension host.");
  return (
    <div className="agw-workspace relative flex h-full min-h-0 w-full">
      <DesktopWorkspaceProvider
        host={runtime.host}
        tracker={runtime.tracker}
        viewLayout={runtime.layout}
      />
    </div>
  );
}
