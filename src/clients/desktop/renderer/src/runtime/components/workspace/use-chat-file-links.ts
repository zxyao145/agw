import { apiGet, getApiErrorMessage } from "@agw/api";
import * as React from "react";

import type { ExtensionHost } from "../../extensions/extension-host";
import { isChatFileLink, parseChatFileLink } from "./chat-file-link-path";

type FileLinkHost = Pick<ExtensionHost, "context" | "layout" | "tabs">;

export function useChatFileLinks(
  { context, layout, tabs }: FileLinkHost,
  tabId: string,
  onKeyboardOpen: (tabId: string) => void,
) {
  const pending = React.useRef<AbortController | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useLayoutEffect(() => () => pending.current?.abort(), [context, layout, tabs, tabId]);

  const openFileLink = React.useCallback(
    async (href: string, keyboard: boolean) => {
      pending.current?.abort();
      const host = { context, layout, tabs };
      const source = getSource(host, tabId);
      if (!source) return;

      const controller = new AbortController();
      pending.current = controller;
      setError(null);

      const isCurrent = () => {
        const current = getSource(host, tabId);
        const sameSource =
          current?.scope === source.scope && current.connectionKey === source.connectionKey;
        return !controller.signal.aborted && sameSource;
      };
      const stopWatching = cancelWhenInactive(host, controller, isCurrent);
      let location;
      try {
        location = await resolveFileLink(context, href, source.scope.projectId, controller.signal);
      } catch (requestError) {
        if (isCurrent()) {
          console.error("Failed to open a chat file link", requestError);
          setError(getApiErrorMessage(requestError));
        }
        return;
      } finally {
        stopWatching();
        if (pending.current === controller) pending.current = null;
      }

      if (!isCurrent()) return;
      const { directoryId, path } = location;
      tabs.openFile(
        { directoryId, path, diffScope: null },
        { preview: false, diffFileView: true, replaceDiffView: true },
      );
      const openedTabId = tabs.getSnapshot().group?.activeTabId;
      if (keyboard && openedTabId) onKeyboardOpen(openedTabId);
    },
    [context, layout, tabs, tabId, onKeyboardOpen],
  );

  const getOpenAction = React.useCallback(
    (href: string) => {
      if (!isChatFileLink(href)) return undefined;
      return (event: React.MouseEvent<HTMLButtonElement>) => {
        void openFileLink(href, event.detail === 0);
      };
    },
    [openFileLink],
  );

  return { getOpenAction, error };
}

function getSource({ context, layout, tabs }: FileLinkHost, tabId: string) {
  const { scope, group } = tabs.getSnapshot();
  const connectionKey = context.connectionKey;
  const activeChat =
    group?.activeTabId === tabId && layout.getSnapshot().fullWorkspaceViewId === null;
  const connectedProject =
    scope && connectionKey && context.connection?.profileId === scope.serverId;
  return activeChat && connectedProject ? { scope, connectionKey } : null;
}

function cancelWhenInactive(
  { context, layout, tabs }: FileLinkHost,
  controller: AbortController,
  isCurrent: () => boolean,
) {
  const cancelIfInactive = () => {
    if (!isCurrent()) controller.abort();
  };
  const unsubscribeTabs = tabs.subscribe(cancelIfInactive);
  const unsubscribeLayout = layout.subscribe(cancelIfInactive);
  const unsubscribeConnection = context.onConnectionChanged(cancelIfInactive);
  return () => {
    unsubscribeTabs();
    unsubscribeLayout();
    unsubscribeConnection();
  };
}

async function resolveFileLink(
  context: FileLinkHost["context"],
  href: string,
  projectId: string,
  abortSignal: AbortSignal,
) {
  const fileLink = parseChatFileLink(href);
  const location = await context.request(
    (signal) =>
      apiGet("/api/files/resolve-link", {
        params: { query: { projectId, ...fileLink } },
        signal,
      }),
    abortSignal,
  );
  if (!location) throw new Error("The Server returned no file location.");
  return location;
}
