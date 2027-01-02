import type { ExecutionSessionKey } from "@agw/chat-runtime";
import type { WorkspaceTabScope } from "@desktop/shared/contracts/workspace-tabs";
import type { DesktopConnectionStatus } from "../runtime-model";

const DEFAULT_DESKTOP_CHAT_HREF = "/desktop/chat/";
const DESKTOP_APP_ORIGIN = "https://desktop.agw.local";

export function buildConversationHref({
  serverId,
  projectId,
  conversationId,
}: ExecutionSessionKey): string {
  return `${DEFAULT_DESKTOP_CHAT_HREF}?${new URLSearchParams({ serverId, projectId, conversationId })}`;
}

export function getLinkedConversationId(
  search: Pick<URLSearchParams, "get">,
  scope: WorkspaceTabScope | null,
  status: DesktopConnectionStatus,
): string | null {
  if (!scope) return null;
  const serverId = search.get("serverId");
  const projectId = search.get("projectId");
  if (serverId && (serverId !== scope.serverId || status !== "ready")) return null;
  if (projectId && projectId !== scope.projectId) return null;
  return search.get("conversationId");
}

export function getDesktopChatReturnHref(returnTo: string | null): string {
  if (!returnTo) return DEFAULT_DESKTOP_CHAT_HREF;

  try {
    const url = new URL(returnTo, DESKTOP_APP_ORIGIN);
    const normalizedPathname = url.pathname.replace(/\/+$/u, "");
    if (url.origin !== DESKTOP_APP_ORIGIN || normalizedPathname !== "/desktop/chat") {
      return DEFAULT_DESKTOP_CHAT_HREF;
    }

    const projectId = url.searchParams.get("projectId");
    return projectId ? `${url.pathname}?${new URLSearchParams({ projectId })}` : url.pathname;
  } catch {
    return DEFAULT_DESKTOP_CHAT_HREF;
  }
}

export function buildSettingsHref(settingsHref: string, chatReturnHref: string): string {
  const hashIndex = settingsHref.indexOf("#");
  const hash = hashIndex >= 0 ? settingsHref.slice(hashIndex) : "";
  const hrefWithoutHash = hashIndex >= 0 ? settingsHref.slice(0, hashIndex) : settingsHref;
  const queryIndex = hrefWithoutHash.indexOf("?");
  const pathname = queryIndex >= 0 ? hrefWithoutHash.slice(0, queryIndex) : hrefWithoutHash;
  const search = queryIndex >= 0 ? hrefWithoutHash.slice(queryIndex + 1) : "";
  const searchParams = new URLSearchParams(search);
  searchParams.set("returnTo", getDesktopChatReturnHref(chatReturnHref));

  return `${pathname}?${searchParams.toString()}${hash}`;
}
