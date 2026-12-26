"use client";

import {
  ChatFilesSidebar,
  type ChatConversationSidebarProps,
  type ChatFilesSidebarProps,
} from "@agw/chat";

import type { ExtensionHost, ExtensionHostSnapshot } from "../../extensions/extension-host";
import type { ExtensionLayoutSampler } from "../../extensions/extension-layout-sampler";
import { BUILT_IN_VIEWS } from "../../extensions/workspace-ids";
import type { ViewOpenRequest } from "../../extensions/workspace-layout-store";
import type { WorkspaceView } from "../../extensions/workspace-registry";
import { DesktopConversationSidebar } from "./desktop-conversation-sidebar";
import { ExtensionView } from "./extension-view";

export type LeftSidebarProps = {
  host: ExtensionHost;
  layout: ExtensionLayoutSampler;
  snapshot: ExtensionHostSnapshot;
  view: WorkspaceView;
  instanceKey: string;
  openRequest: ViewOpenRequest | undefined;
  conversation: ChatConversationSidebarProps;
  files: ChatFilesSidebarProps;
};

/** 渲染 `activeSidebarViewId` 对应的视图。Renders the view of `activeSidebarViewId`. */
export function LeftSidebar(props: LeftSidebarProps) {
  const { view } = props;
  return (
    <aside className="agw-left-sidebar" aria-label={view.title} data-view-id={view.id}>
      {view.id === BUILT_IN_VIEWS.conversations ? (
        <DesktopConversationSidebar {...props.conversation} />
      ) : view.id === BUILT_IN_VIEWS.files ? (
        <ChatFilesSidebar {...props.files} />
      ) : (
        <ExtensionView
          key={props.instanceKey}
          host={props.host}
          layout={props.layout}
          snapshot={props.snapshot}
          instanceKey={props.instanceKey}
          view={view}
          openRequest={props.openRequest}
        />
      )}
    </aside>
  );
}
