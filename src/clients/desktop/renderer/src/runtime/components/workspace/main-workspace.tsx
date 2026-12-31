"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { useChatProject } from "@agw/chat";
import { SourceEditorScope } from "@agw/code-view";
import {
  executionSessionManager,
  type ConversationStatus,
  type ExecutionStatus,
} from "@agw/chat-runtime";
import { NotificationsPage } from "@agw/notifications";
import { FileToolbarContext } from "@agw/projects";

import type { ExtensionHost, ExtensionHostSnapshot } from "../../extensions/extension-host";
import type { ExtensionLayoutSampler } from "../../extensions/extension-layout-sampler";
import { BUILT_IN_VIEWS, tabIdOfInstance, tabInstanceKey } from "../../extensions/workspace-ids";
import type { WorkspaceLayoutState } from "../../extensions/workspace-layout-store";
import { activeViewIdOf, type TabGroup, type WorkspaceTab } from "../../extensions/workspace-tab";
import { activeTabOf, type WorkspaceTabsSnapshot } from "../../extensions/workspace-tabs-store";
import { ChatTabPanel, type ChatSelection, type DesktopChatActions } from "./chat-tab-panel";
import { EmptyWorkspace } from "./empty-workspace";
import { ExtensionTabView, reloadExtensionView } from "./extension-view";
import { TabToolbar } from "./tab-toolbar";
import { WindowFloatingChatButton } from "./window-floating-chat-button";
import { describeTabs, WorkspaceTabBar } from "./workspace-tab-bar";

const FileTabPanel = React.lazy(() =>
  import("./file-tab-panel").then((module) => ({ default: module.FileTabPanel })),
);
const JobsWorkspace = React.lazy(() =>
  import("./jobs-workspace").then((module) => ({ default: module.JobsWorkspace })),
);
const EventsPage = React.lazy(() =>
  import("@agw/events").then((module) => ({ default: module.EventsPage })),
);

export type MainWorkspaceProps = {
  host: ExtensionHost;
  layout: ExtensionLayoutSampler;
  snapshot: ExtensionHostSnapshot;
  workspaceLayout: WorkspaceLayoutState;
  tabs: WorkspaceTabsSnapshot;
  floatingAllowed: boolean;
  fileViewerDefaults: Readonly<Record<string, string>>;
  onSetDefaultFileViewer?: (fileName: string, viewerId: string | null) => void;
  getChatActions(conversationId: string | null): DesktopChatActions;
  onChatSelection(id: string, selection: ChatSelection): void;
  onOpenSource(path: string, lineNumber: number): void;
  sourceTarget?: { tabId: string; lineNumber: number; onReveal(): void };
};

function notificationIdFromRequest(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("notificationId" in value)) return null;
  return typeof value.notificationId === "string" ? value.notificationId : null;
}

function useMountedTabs(tabs: readonly WorkspaceTab[], activeTabId: string | null) {
  const [mounted, setMounted] = React.useState<ReadonlySet<string>>(() => new Set());
  React.useEffect(() => {
    setMounted((current) => {
      const next = new Set(
        tabs.filter((tab) => current.has(tab.id) || tab.id === activeTabId).map((tab) => tab.id),
      );
      return next.size === current.size && [...next].every((id) => current.has(id))
        ? current
        : next;
    });
  }, [tabs, activeTabId]);
  return mounted;
}

function TabPanel({
  workspace,
  tab,
  active,
  onKeyboardFileOpen,
  keyboardFileTabId,
}: {
  workspace: MainWorkspaceProps;
  tab: WorkspaceTab;
  active: boolean;
  onKeyboardFileOpen(tabId: string): void;
  keyboardFileTabId: string | undefined;
}) {
  const { host, layout, snapshot } = workspace;
  switch (tab.kind) {
    case "chat":
      return (
        <ChatTabPanel
          host={host}
          tab={tab}
          active={active}
          {...workspace.getChatActions(tab.conversationId)}
          onKeyboardFileOpen={onKeyboardFileOpen}
          onSelectionChange={(selection) => workspace.onChatSelection(tab.id, selection)}
        />
      );
    case "file":
      return (
        <React.Suspense fallback={null}>
          <FileTabPanel
            host={host}
            layout={layout}
            snapshot={snapshot}
            tab={tab}
            active={active}
            sourceAutoFocus={tab.id !== keyboardFileTabId}
            reveal={
              active && workspace.sourceTarget?.tabId === tab.id
                ? workspace.sourceTarget
                : undefined
            }
            fileViewerDefaults={workspace.fileViewerDefaults}
            onSetDefaultFileViewer={workspace.onSetDefaultFileViewer}
          />
        </React.Suspense>
      );
    case "extension":
      return (
        <ExtensionTabView
          host={host}
          layout={layout}
          snapshot={snapshot}
          tab={tab}
          active={active}
          onClose={() => void host.tabs.close([tab.id])}
        />
      );
  }
}

function TabPanels({
  workspace,
  group,
  activeTabId,
  tabStripVisible,
  onKeyboardFileOpen,
  keyboardFileTabId,
}: {
  workspace: MainWorkspaceProps;
  group: TabGroup;
  activeTabId: string | null;
  tabStripVisible: boolean;
  onKeyboardFileOpen(tabId: string): void;
  keyboardFileTabId: string | undefined;
}) {
  const mounted = useMountedTabs(group.tabs, activeTabId);
  return group.tabs.map((tab) => {
    const active = tab.id === activeTabId;
    return (
      <div
        key={tab.id}
        id={`workspace-tab-panel-${tab.id}`}
        role={tabStripVisible ? "tabpanel" : undefined}
        aria-labelledby={tabStripVisible ? `workspace-tab-${tab.id}` : undefined}
        data-workspace-tab-panel={tab.id}
        data-tab-kind={tab.kind}
        data-conversation-id={tab.kind === "chat" ? (tab.conversationId ?? undefined) : undefined}
        hidden={!active}
        className={active ? "agw-tab-panel flex min-h-0 flex-1 flex-col" : "agw-tab-panel hidden"}
      >
        {active || mounted.has(tab.id) ? (
          <TabPanel
            workspace={workspace}
            tab={tab}
            active={active}
            onKeyboardFileOpen={onKeyboardFileOpen}
            keyboardFileTabId={keyboardFileTabId}
          />
        ) : null}
      </div>
    );
  });
}

function useTabPresentation({ host, snapshot, tabs: { scope, group } }: MainWorkspaceProps) {
  const { projectDirectories, conversationStatuses, onlyDiff } = useChatProject();
  React.useSyncExternalStore(
    executionSessionManager.subscribe,
    executionSessionManager.getSnapshot,
    executionSessionManager.getSnapshot,
  );
  const registry = React.useSyncExternalStore(
    host.registry.subscribe,
    host.registry.getSnapshot,
    host.registry.getSnapshot,
  );
  if (!group || !scope) return { registry, tabViews: [] };
  const statuses = new Map<string, ConversationStatus | ExecutionStatus>(conversationStatuses);
  const unsaved = new Set(snapshot.unsavedSourceTabIds);
  for (const key of snapshot.unsavedInstanceKeys) {
    const tabId = tabIdOfInstance(key);
    if (tabId !== null) unsaved.add(tabId);
  }
  for (const tab of group.tabs) {
    if (tab.kind === "chat") {
      const conversationId = tab.conversationId ?? tab.draftId;
      const status = executionSessionManager.getConversationActivity({ ...scope, conversationId });
      if (status !== "idle") statuses.set(conversationId, status);
    }
  }
  return {
    registry,
    tabViews: describeTabs(group, {
      projectId: scope.projectId,
      directories: projectDirectories,
      onlyDiff,
      conversationStatuses: statuses,
      unsavedTabIds: unsaved,
      view: (id) => registry.views.get(id),
    }),
  };
}

function FullWorkspaceView({ workspace }: { workspace: MainWorkspaceProps }) {
  const {
    host,
    tabs: { scope },
    workspaceLayout,
  } = workspace;
  switch (workspaceLayout.fullWorkspaceViewId) {
    case BUILT_IN_VIEWS.jobs:
      return (
        <React.Suspense fallback={null}>
          <JobsWorkspace />
        </React.Suspense>
      );
    case BUILT_IN_VIEWS.events:
      return (
        <div className="agw-events-view min-h-0 flex-1 overflow-y-auto agw-scrollbar">
          <React.Suspense fallback={null}>
            <EventsPage />
          </React.Suspense>
        </div>
      );
    case BUILT_IN_VIEWS.notifications: {
      const request = workspaceLayout.openRequests[BUILT_IN_VIEWS.notifications];
      return (
        <NotificationsPage
          key={request?.sequence}
          desktopBridge={typeof window === "undefined" ? null : window.agwDesktop}
          serverId={scope?.serverId ?? host.context.snapshot().server.id}
          initialNotificationId={notificationIdFromRequest(request?.params)}
          liveUpdatesEnabled={false}
        />
      );
    }
    default:
      return null;
  }
}

function WorkspacePanels({
  workspace,
  group,
  tabStripVisible,
  onKeyboardFileOpen,
  keyboardFileTabId,
}: {
  workspace: MainWorkspaceProps;
  group: TabGroup;
  tabStripVisible: boolean;
  onKeyboardFileOpen(tabId: string): void;
  keyboardFileTabId: string | undefined;
}) {
  const { host, workspaceLayout } = workspace;
  const activeTabId = workspaceLayout.fullWorkspaceViewId === null ? group.activeTabId : null;
  return (
    <>
      <SourceEditorScope hasFiles={group.tabs.some((tab) => tab.kind === "file")}>
        <TabPanels
          workspace={workspace}
          group={group}
          activeTabId={activeTabId}
          tabStripVisible={tabStripVisible}
          onKeyboardFileOpen={onKeyboardFileOpen}
          keyboardFileTabId={keyboardFileTabId}
        />
      </SourceEditorScope>
      {activeTabId === null && workspaceLayout.fullWorkspaceViewId === null ? (
        <EmptyWorkspace onNewConversation={() => host.tabs.openNewConversation()} />
      ) : null}
    </>
  );
}

function WorkspaceTabStrip({
  workspace,
  tabViews,
  group,
}: {
  workspace: MainWorkspaceProps;
  tabViews: ReturnType<typeof describeTabs>;
  group: TabGroup;
}) {
  const { host } = workspace;
  const { tabs } = host;
  function reloadView(tabId: string) {
    const tab = group.tabs.find((item) => item.id === tabId);
    if (tab?.kind !== "extension") return;
    const view = host.registry.getSnapshot().views.get(tab.viewId);
    if (view) void reloadExtensionView(host, view, tabInstanceKey(tabId));
  }
  return (
    <WorkspaceTabBar
      tabs={tabViews}
      activeTabId={group.activeTabId}
      onActivate={(id) => tabs.activate(id)}
      onPin={(id) => tabs.pin(id)}
      onClose={(ids) => void tabs.close(ids)}
      onMove={(id, index) => tabs.move(id, index)}
      onNewConversation={() => tabs.openNewConversation()}
      onReloadView={reloadView}
    />
  );
}

export function MainWorkspace(props: MainWorkspaceProps) {
  const {
    host,
    snapshot,
    tabs: { scope, group, error },
    workspaceLayout,
    floatingAllowed,
  } = props;
  const { registry, tabViews } = useTabPresentation(props);
  const fullView = workspaceLayout.fullWorkspaceViewId;
  const activeTab = activeTabOf(group);
  const instanceKey = activeTab?.kind === "extension" ? tabInstanceKey(activeTab.id) : null;
  const toolbar = instanceKey && snapshot.tabToolbarItems[instanceKey];
  const [fileActions, setFileActions] = React.useState<HTMLDivElement | null>(null);
  const renderFileToolbar = React.useCallback(
    (actions: React.ReactNode) => fileActions && createPortal(actions, fileActions),
    [fileActions],
  );
  const [focusRequest, setFocusRequest] = React.useState<{ tabId: string } | null>(null);
  const onKeyboardFileOpen = React.useCallback((tabId: string) => setFocusRequest({ tabId }), []);
  React.useLayoutEffect(() => {
    if (!focusRequest) return;
    if (fullView !== null || host.tabs.getSnapshot().group?.activeTabId !== focusRequest.tabId) {
      setFocusRequest(null);
    } else if (activeTab?.id === focusRequest.tabId) {
      document.getElementById(`workspace-tab-${focusRequest.tabId}`)?.focus();
    }
  }, [activeTab?.id, focusRequest, fullView, host]);

  if (error) throw error;
  const tabStripVisible = fullView === null && tabViews.length > 0;
  const activeViewId = fullView ?? (activeTab ? activeViewIdOf(activeTab) : "agw.empty");
  const activeTitle = fullView
    ? registry.views.get(fullView)?.title
    : (tabViews.find((view) => view.tab.id === activeTab?.id)?.title ??
      (activeTab?.kind === "chat" ? "New conversation" : undefined));
  const groupKey = scope ? JSON.stringify([scope.serverId, scope.projectId]) : null;

  return (
    <div className="agw-workspace-content flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {group && tabStripVisible ? (
        <div className="agw-workspace-toolbar">
          <WorkspaceTabStrip key={groupKey} workspace={props} group={group} tabViews={tabViews} />
          <div ref={setFileActions} className="agw-workspace-file-actions">
            {instanceKey && toolbar ? (
              <TabToolbar
                key={instanceKey}
                items={toolbar}
                onSelect={(item) => host.selectTabToolbarItem(instanceKey, item)}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      <main
        className="agw-main-workspace relative"
        aria-label={activeTitle ?? "Workspace"}
        data-view-id={activeViewId}
        data-tab-id={fullView === null ? activeTab?.id : undefined}
      >
        <WindowFloatingChatButton host={host} snapshot={snapshot} hidden={!floatingAllowed} />
        <FullWorkspaceView workspace={props} />
        {group && scope ? (
          <FileToolbarContext value={renderFileToolbar}>
            <WorkspacePanels
              key={groupKey}
              workspace={props}
              group={group}
              tabStripVisible={tabStripVisible}
              onKeyboardFileOpen={onKeyboardFileOpen}
              keyboardFileTabId={focusRequest?.tabId}
            />
          </FileToolbarContext>
        ) : null}
      </main>
    </div>
  );
}
