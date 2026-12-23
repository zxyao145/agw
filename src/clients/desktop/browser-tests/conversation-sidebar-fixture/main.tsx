import { useState } from "react";
import { createRoot } from "react-dom/client";
import Router from "next/router";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { adaptForAppRouterInstance } from "next/dist/shared/lib/router/adapters";
import { configureApiRuntime } from "@agw/api";
import { ChatFilesSidebar, ChatProjectProvider, ExecutionPlatformProvider } from "@agw/chat";
import { executionSessionManager } from "@agw/chat-runtime";
import { Button, TooltipProvider, createQueryClient } from "@agw/components";
import { QueryClientProvider } from "@agw/components/query";
import { DesktopToaster } from "../../renderer/src/runtime/components/desktop-toaster";
import { DesktopConversationSidebar } from "../../renderer/src/runtime/components/workspace/desktop-conversation-sidebar";
import { ServerQueryClientRegistry } from "../../renderer/src/runtime/query-client-registry";
import "./styles.css";

const search = new URLSearchParams(location.search);
const serverUrl = search.get("serverUrl")!;
const otherServerUrl = search.get("otherServerUrl");
const token = search.get("token");
const projectId = search.get("projectId")!;
const historicalId = search.get("historicalId")!;
const otherProjectId = search.get("otherProjectId");
const registry = new ServerQueryClientRegistry(() => {
  const client = createQueryClient();
  const options = client.getDefaultOptions();
  client.setDefaultOptions({ ...options, queries: { ...options.queries, retry: false } });
  return client;
});
const router = adaptForAppRouterInstance(Router);
configureApiRuntime({ baseUrl: serverUrl, token });

function Files() {
  const [selection, setSelection] = useState<{ path: string; line?: number } | null>(null);
  return (
    <>
      <aside className="agw-left-sidebar">
        <ChatFilesSidebar
          selectedFile={selection && { ...selection, directoryId: null }}
          onOpenSource={(path, line) => setSelection({ path, line })}
          onFileSelected={(path) => setSelection({ path })}
        />
      </aside>
      <output aria-label="Selected source">
        {selection && selection.path + ":" + selection.line}
      </output>
    </>
  );
}

function App() {
  const [baseUrl, setBaseUrl] = useState(serverUrl);
  const [selectedProjectId, setSelectedProjectId] = useState(projectId);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [tab, setTab] = useState("");
  const [loadedCount, setLoadedCount] = useState(0);
  const [actionTitle, setActionTitle] = useState("");
  const client = registry.get(
    {
      id: baseUrl,
      name: baseUrl,
      baseUrl,
      kind: "remote",
      apiMajorVersion: 1,
      allowInsecureHttp: true,
    },
    token,
  );
  return (
    <QueryClientProvider client={client}>
      <AppRouterContext value={router}>
        <SearchParamsContext value={new URLSearchParams({ projectId: selectedProjectId })}>
          <ExecutionPlatformProvider serverId={baseUrl}>
            <ChatProjectProvider key={baseUrl} routeBasePath="/" activeConversationId={activeId}>
              <TooltipProvider delayDuration={0}>
                <div className="h-[260px] w-[360px]">
                  {search.has("files") ? (
                    <Files />
                  ) : (
                    <DesktopConversationSidebar
                      currentConversationId={activeId}
                      onConversationSelect={(item, { pinned }) => {
                        setActiveId(item.conversationId);
                        setTab(pinned ? "Pinned" : "Preview");
                      }}
                      onConversationsLoaded={(items) => setLoadedCount(items.length)}
                      onNewConversation={() => {
                        setActiveId(null);
                        setTab("New");
                      }}
                      onConversationDeleted={(id) => {
                        if (id === activeId) setActiveId(null);
                      }}
                      onAllConversationsDeleted={() => setActiveId(null)}
                      itemActions={[
                        {
                          id: "inspect",
                          title: "Inspect title",
                          onSelect: ({ title }) => setActionTitle(title),
                        },
                      ]}
                    />
                  )}
                </div>
                <Button onClick={() => setActiveId(historicalId)}>Open historical tab</Button>
                <Button
                  onClick={() =>
                    executionSessionManager.conversationStatuses.turnStarted(
                      { serverId: baseUrl, projectId: selectedProjectId },
                      historicalId,
                      crypto.randomUUID(),
                    )
                  }
                >
                  Start another turn
                </Button>
                {otherServerUrl && (
                  <Button
                    onClick={() => {
                      const nextUrl = baseUrl === serverUrl ? otherServerUrl : serverUrl;
                      configureApiRuntime({ baseUrl: nextUrl, token });
                      setActiveId(null);
                      setBaseUrl(nextUrl);
                    }}
                  >
                    Switch Server
                  </Button>
                )}
                {otherProjectId && (
                  <Button
                    onClick={() => {
                      setActiveId(null);
                      setSelectedProjectId((current) =>
                        current === projectId ? otherProjectId : projectId,
                      );
                    }}
                  >
                    Switch project
                  </Button>
                )}
                <output aria-label="Active tab mode">{tab}</output>
                <output aria-label="Conversations loaded">{loadedCount}</output>
                <output aria-label="Inspected title">{actionTitle}</output>
              </TooltipProvider>
            </ChatProjectProvider>
          </ExecutionPlatformProvider>
        </SearchParamsContext>
      </AppRouterContext>
      <DesktopToaster />
    </QueryClientProvider>
  );
}

createRoot(document.getElementById("app")!).render(<App />);
