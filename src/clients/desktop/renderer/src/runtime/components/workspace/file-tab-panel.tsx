"use client";

import * as React from "react";
import {
  ChatFilePane,
  FileDocumentProvider,
  useChatProject,
  useExecutionPlatform,
  type ChatFilePaneProps,
} from "@agw/chat";
import { CodeViewLocationContext, type CodeViewLocation } from "@agw/code-view";
import type { FileViewerFile } from "@agw/extension-sdk";

import { formatCloudUri } from "../../extensions/cloud-file-system";
import type { ExtensionHost, ExtensionHostSnapshot } from "../../extensions/extension-host";
import type { ExtensionLayoutSampler } from "../../extensions/extension-layout-sampler";
import { fileBaseName } from "../../extensions/file-viewer-patterns";
import { fileViewerInstanceKey } from "../../extensions/workspace-ids";
import { fileViewerDefault } from "../../extensions/workspace-registry";
import type { FileTab } from "../../extensions/workspace-tab";
import { useEditableSource } from "../../source/use-editable-source";
import { ExtensionView, ExtensionViewInfo, reloadExtensionView } from "./extension-view";
import { TabToolbar } from "./tab-toolbar";
import { WorkspaceIconView } from "./workspace-icon";

function FileFloatingChatContext({
  host,
  context,
}: {
  host: ExtensionHost;
  context: Record<string, string>;
}) {
  React.useEffect(() => {
    host.setSourceFloatingChatContext(context);
  }, [host, context]);
  React.useEffect(() => () => host.closeSourceFloatingChat(), [host]);
  return null;
}

type FileTabPanelProps = {
  host: ExtensionHost;
  layout: ExtensionLayoutSampler;
  snapshot: ExtensionHostSnapshot;
  tab: FileTab;
  active: boolean;
  sourceAutoFocus: boolean;
  reveal?: NonNullable<ChatFilePaneProps["editableSource"]>["reveal"];
  fileViewerDefaults: Readonly<Record<string, string>>;
  onSetDefaultFileViewer?: (fileName: string, viewerId: string | null) => void;
};

function useFileLocation({ directoryId, path }: FileTab) {
  const { selectedProjectId, projectDirectories } = useChatProject();
  const { serverId } = useExecutionPlatform();
  const directory = projectDirectories.find((item) => item.id === directoryId);
  const name = fileBaseName(path);
  return React.useMemo(() => {
    if (!selectedProjectId || !directory) return { name, file: null, fileChatContext: null };
    const file: FileViewerFile = {
      name,
      projectId: selectedProjectId,
      uri: formatCloudUri({ serverId, projectId: selectedProjectId, directoryId, path }),
    };
    const fileChatContext: Record<string, string> = {
      projectId: selectedProjectId,
      ...(directory.id ? { directoryId: directory.id } : {}),
      ...(directory.name ? { directoryName: directory.name } : {}),
      projectRelativePath: path,
    };
    return { name, file, fileChatContext };
  }, [selectedProjectId, directory, name, serverId, directoryId, path]);
}

function useFileTabSource(
  host: ExtensionHost,
  { id, directoryId, path }: FileTab,
  file: FileViewerFile | null,
) {
  const { subscribeFileChanges } = useChatProject();
  const editableSource = useEditableSource(host, id, file);
  React.useEffect(
    () =>
      subscribeFileChanges((change) => {
        if (change.kind === "reset" && change.path === path && change.directoryId === directoryId) {
          host.sourceDocuments.get(id)?.state.reloadChanged();
        }
      }),
    [host, id, directoryId, path, subscribeFileChanges],
  );
  return editableSource;
}

function useFileViewers(
  props: FileTabPanelProps,
  file: FileViewerFile | null,
  name: string,
  source: ReturnType<typeof useEditableSource>["document"],
) {
  const { host, tab, fileViewerDefaults, snapshot } = props;
  const registry = React.useSyncExternalStore(
    host.registry.subscribe,
    host.registry.getSnapshot,
    host.registry.getSnapshot,
  );
  const instanceKeyOf = (viewerId: string) => fileViewerInstanceKey(tab.id, viewerId);
  const matching = file ? host.registry.fileViewersFor(name, fileViewerDefaults) : [];
  const target = props.active ? snapshot.pendingFileFragment : undefined;
  const fileViewers: ChatFilePaneProps["fileViewers"] = matching.map((view) => {
    const instanceKey = instanceKeyOf(view.id);
    const items = snapshot.fileHeaderItems[instanceKey] ?? [];
    const toolbar = snapshot.tabToolbarItems[instanceKey];
    const shared = host.sharesDraft(instanceKey);
    const pending = snapshot.unsavedInstanceKeys.includes(instanceKey);
    return {
      id: view.id,
      title: view.title,
      hasFragment: target?.uri === file?.uri && target?.extensionId === view.extensionId,
      icon: <WorkspaceIconView icon={view.icon} />,
      unsaved: pending || (shared && !!source?.unsaved),
      saveStatus:
        snapshot.saveStatuses[instanceKey] ??
        (shared
          ? pending && source?.saveStatus === "saved"
            ? "unsaved"
            : (source?.saveStatus ?? null)
          : null),
      flushDraft: shared ? () => host.flushDraft(instanceKey) : undefined,
      topItems: items.filter((item) => item.placement === "top"),
      bottomItems: items.filter((item) => item.placement === "bottom"),
      renderTabToolbar: toolbar
        ? (menu, onCloseAutoFocus) => (
            <TabToolbar
              key={instanceKey}
              items={toolbar}
              onSelect={(item) => host.selectTabToolbarItem(instanceKey, item)}
              onCloseAutoFocus={onCloseAutoFocus}
            >
              {menu}
            </TabToolbar>
          )
        : undefined,
    };
  });
  return {
    fileViewers,
    viewFor: (viewerId: string) => registry.views.get(viewerId),
    instanceKeyOf,
  };
}

function fileViewerControls(
  props: FileTabPanelProps & ReturnType<typeof useFileLocation>,
  { viewFor, instanceKeyOf }: ReturnType<typeof useFileViewers>,
): Pick<
  ChatFilePaneProps,
  | "renderFileViewer"
  | "onReloadFileViewer"
  | "onReloadFileViewerDocument"
  | "renderFileViewerInfo"
  | "onSelectFileViewerItem"
  | "onRestoreFileViewerFocus"
> {
  const { host, layout, snapshot, active, file, fileChatContext } = props;
  const renderFileViewer: ChatFilePaneProps["renderFileViewer"] = (viewerId) => {
    const view = viewFor(viewerId);
    const instanceKey = instanceKeyOf(viewerId);
    return view && file ? (
      <React.Fragment key={instanceKey}>
        {active && fileChatContext && !host.hasFloatingChat(instanceKey) ? (
          <FileFloatingChatContext host={host} context={fileChatContext} />
        ) : null}
        <ExtensionView
          host={host}
          layout={layout}
          snapshot={snapshot}
          view={view}
          active={active}
          instanceKey={instanceKey}
          openRequest={undefined}
          file={file}
        />
      </React.Fragment>
    ) : null;
  };
  return {
    renderFileViewer,
    onReloadFileViewer: (viewerId) => {
      const view = viewFor(viewerId);
      if (view) void reloadExtensionView(host, view, instanceKeyOf(viewerId));
    },
    onReloadFileViewerDocument: (viewerId) =>
      host.reloadFileViewerDocument(instanceKeyOf(viewerId)),
    renderFileViewerInfo: (viewerId) => {
      const view = viewFor(viewerId);
      return view ? <ExtensionViewInfo view={view} /> : null;
    },
    onSelectFileViewerItem: (viewerId, itemId, entryId) =>
      host.selectFileHeaderItem(instanceKeyOf(viewerId), itemId, entryId),
    onRestoreFileViewerFocus: (viewerId) =>
      active && host.restoreFileViewerFocus(instanceKeyOf(viewerId)),
  };
}

function FileTabContent(props: FileTabPanelProps & ReturnType<typeof useFileLocation>) {
  const {
    host,
    tab,
    active,
    sourceAutoFocus,
    fileViewerDefaults,
    onSetDefaultFileViewer,
    file,
    name,
    fileChatContext,
  } = props;
  const editableSource = useFileTabSource(host, tab, file);
  const viewers = useFileViewers(props, file, name, editableSource.document);
  const reportLocation = React.useCallback(
    (location: CodeViewLocation | null) => {
      if (!fileChatContext) return;
      const fields = Object.entries(location ?? {}).map(([key, value]) => [key, String(value)]);
      host.updateSourceFloatingChatLocation({ ...fileChatContext, ...Object.fromEntries(fields) });
    },
    [host, fileChatContext],
  );
  const pane = (
    <ChatFilePane
      fileViewers={viewers.fileViewers}
      {...fileViewerControls(props, viewers)}
      defaultFileViewerId={fileViewerDefault(fileViewerDefaults, name)}
      onSetDefaultFileViewer={
        onSetDefaultFileViewer && ((viewerId) => onSetDefaultFileViewer(name, viewerId))
      }
      editableSource={{
        ...editableSource,
        active,
        autoFocus: sourceAutoFocus,
        reveal: props.reveal,
      }}
      renderSourceAccessory={() =>
        active && fileChatContext ? (
          <FileFloatingChatContext host={host} context={fileChatContext} />
        ) : null
      }
    />
  );
  return (
    <CodeViewLocationContext value={active ? reportLocation : null}>{pane}</CodeViewLocationContext>
  );
}

export function FileTabPanel(props: FileTabPanelProps) {
  const { host, tab } = props;
  const { id, directoryId, path, diffScope, diffFileView } = tab;
  const location = useFileLocation(tab);
  return (
    <FileDocumentProvider
      directoryId={directoryId}
      path={path}
      diffScope={diffScope}
      onlyDiff={diffScope !== null ? true : undefined}
      diffFileView={diffFileView}
      onDiffFileViewChange={(value) =>
        host.tabs.setFileView(id, { diffScope, diffFileView: value })
      }
      readSourceContent={false}
    >
      <FileTabContent {...props} {...location} />
    </FileDocumentProvider>
  );
}
