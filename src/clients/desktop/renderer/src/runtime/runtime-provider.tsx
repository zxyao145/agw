"use client";

import * as React from "react";

import type {
  AgwDesktopBridge,
  AppearanceSettings,
  DesktopRuntimeState,
  DesktopSettingsUpdate,
  ServerProfile,
} from "@desktop/shared/contracts";
import { DEFAULT_APPEARANCE } from "@desktop/shared/appearance";
import { configureApiRuntime, resetApiRuntime } from "@agw/api";
import {
  ConversationImagePlatformProvider,
  ExecutionPlatformProvider,
  MarkdownRendererProvider,
  type ImageContextMenuRequest,
} from "@agw/chat";
import { TiptapMarkdown } from "@agw/chat/markdown-tiptap";
import { configureExecutionRuntime, executionSessionManager } from "@agw/chat-runtime";
import { createQueryClient } from "@agw/components";
import { QueryClientProvider, type InfiniteData, type QueryClient } from "@agw/components/query";
import { getProjectConversationDetails, type ConversationPage } from "@agw/projects";
import { toast } from "sonner";
import {
  classifyDesktopConnection,
  getActiveServerProfile,
  getEffectiveActiveServerProfile,
  type DesktopConnectionStatus,
  type ServerInfo,
} from "./runtime-model";
import { ServerQueryClientRegistry } from "./query-client-registry";
import { connectServer, probeServer } from "./server-connection";
import { AppearanceProvider } from "./appearance/appearance-provider";
import { DesktopCodeViewAppearance } from "./appearance/code-view-appearance";
import { ThemeProvider } from "./appearance/theme-provider";
import { getExtensionRuntime } from "./extensions/extension-runtime";

declare global {
  interface Window {
    agwDesktop?: AgwDesktopBridge;
  }
}

/** 当前连接的登录用户，来自 `/api/auth/session`。The signed-in user of the current connection, from `/api/auth/session`. */
export type DesktopAuthUser = {
  userId: string;
  displayName: string | null;
  loginProvider: string | null;
  isAdmin: boolean;
};

type DesktopRuntimeContextValue = {
  isDesktop: boolean;
  status: DesktopConnectionStatus;
  connectionStartedAt: number | null;
  runtimeState: DesktopRuntimeState | null;
  activeProfile: ServerProfile | null;
  serverInfo: ServerInfo | null;
  authUser: DesktopAuthUser | null;
  error: string | null;
  refresh(): Promise<void>;
  saveSettings(settings: DesktopSettingsUpdate): Promise<void>;
  saveToken(profileId: string, token: string): Promise<void>;
};

const DesktopRuntimeContext = React.createContext<DesktopRuntimeContextValue | null>(null);

type AuthSession = {
  accessMode?: string;
  userId?: string | null;
  displayName?: string | null;
  loginProvider?: string | null;
  isAdmin?: boolean;
};

function toAuthUser(session: AuthSession | null): DesktopAuthUser | null {
  if (!session?.userId) return null;
  return {
    userId: session.userId,
    displayName: session.displayName ?? null,
    loginProvider: session.loginProvider ?? null,
    isAdmin: session.isAdmin ?? false,
  };
}

function showImageContextMenu(request: ImageContextMenuRequest): Promise<void> {
  return window.agwDesktop!.showImageContextMenu(request);
}

/** Bearer 校验通过时返回 session，否则为 null。Returns the session when Bearer access is valid, otherwise null. */
async function readBearerSession(
  profile: ServerProfile,
  token: string,
  signal?: AbortSignal,
): Promise<AuthSession | null> {
  const response = await fetch(`${profile.baseUrl.replace(/\/+$/u, "")}/api/auth/session`, {
    credentials: "omit",
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  const body = (await response.json()) as { data?: AuthSession };
  return response.ok && body.data?.accessMode === "bearer" ? body.data : null;
}

function configureClients(
  profile: ServerProfile,
  token: string | null,
  explicitAuth = false,
): void {
  const config = { baseUrl: profile.baseUrl, token, explicitAuth };
  configureApiRuntime(config);
  // Browser WebSockets cannot carry the explicit-auth header. An invalid bearer
  // sentinel prevents LocalTrusted fallback while an OIDC profile is signed out.
  configureExecutionRuntime({
    ...config,
    token: explicitAuth && !token ? "agw_signed_out" : token,
  });
}

export function DesktopRuntimeProvider({ children }: { children: React.ReactNode }) {
  const isDesktop = typeof window !== "undefined" && Boolean(window.agwDesktop);
  const [status, setStatus] = React.useState<DesktopConnectionStatus>("loading");
  const [connectionStartedAt, setConnectionStartedAt] = React.useState<number | null>(null);
  const [runtimeState, setRuntimeState] = React.useState<DesktopRuntimeState | null>(null);
  const [serverInfo, setServerInfo] = React.useState<ServerInfo | null>(null);
  const [authUser, setAuthUser] = React.useState<DesktopAuthUser | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const setupAttempted = React.useRef(new Set<string>());
  const sessionOwners = React.useRef(new Map<string, string | null>());
  const platform = runtimeState?.platform ?? "browser";

  // 每个 profile 最多保留一份 QueryClient；地址或 token 变化会安全冷启动。
  const queryClientRegistryRef = React.useRef<ServerQueryClientRegistry | null>(null);
  if (queryClientRegistryRef.current === null) {
    queryClientRegistryRef.current = new ServerQueryClientRegistry(createQueryClient);
  }
  const queryClientRef = React.useRef<QueryClient | null>(null);
  const [queryClient, setQueryClient] = React.useState<QueryClient>(() => {
    const client = createQueryClient();
    queryClientRef.current = client;
    return client;
  });
  // 每次 connect 递增 generation 并中断上一次连接，防止较慢的旧连接覆盖新连接。
  const connectGenerationRef = React.useRef(0);
  const connectAbortRef = React.useRef<AbortController | null>(null);

  const activateQueryClient = React.useCallback((profile: ServerProfile, token: string | null) => {
    const client = queryClientRegistryRef.current!.get(profile, token);
    if (queryClientRef.current === client) return;
    queryClientRef.current?.cancelQueries();
    queryClientRef.current = client;
    setQueryClient(client);
  }, []);

  React.useEffect(() => {
    const root = document.documentElement;
    root.dataset.agwDesktop = String(isDesktop);
    root.dataset.agwPlatform = platform;

    return () => {
      delete root.dataset.agwDesktop;
      delete root.dataset.agwPlatform;
    };
  }, [isDesktop, platform]);

  React.useEffect(() => {
    const bridge = isDesktop ? window.agwDesktop : undefined;
    if (!bridge) return;

    const openExternalLink = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const link = target?.closest<HTMLAnchorElement>('a[target="_blank"][href]');
      if (!link) return;

      const url = new URL(link.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return;

      event.preventDefault();
      void bridge.openExternal(url.toString()).catch((openError) => {
        toast.error(
          openError instanceof Error
            ? openError.message
            : "Unable to open the link in your system browser.",
        );
      });
    };

    document.addEventListener("click", openExternalLink, true);
    return () => document.removeEventListener("click", openExternalLink, true);
  }, [isDesktop]);

  // 后台 turn 进入终态时请求主进程显示系统通知；interrupted 多为用户主动停止，不通知。
  // 标题只向事件所属的激活 Server 查询；旧 Server 的残留执行完成时不查，避免打错 Server。
  React.useEffect(() => {
    const bridge = isDesktop ? window.agwDesktop : undefined;
    if (!bridge) return;
    return executionSessionManager.subscribeTurnFinished(({ key, status }) => {
      if (status === "interrupted") return;
      void resolveTurnNotificationTitle(
        key.serverId,
        key.projectId,
        key.conversationId,
        activeProfileIdRef.current,
        queryClientRef.current,
      ).then((title) => {
        void bridge.showTurnNotification({ status, title });
      });
    });
  }, [isDesktop]);

  const connect = React.useCallback(
    async (providedState?: DesktopRuntimeState) => {
      const generation = ++connectGenerationRef.current;
      connectAbortRef.current?.abort();
      const abortController = new AbortController();
      connectAbortRef.current = abortController;

      const bridge = window.agwDesktop;
      if (!bridge) {
        resetApiRuntime();
        configureExecutionRuntime({ baseUrl: "", token: null });
        if (generation === connectGenerationRef.current) setStatus("ready");
        return;
      }

      if (generation === connectGenerationRef.current) {
        setStatus("loading");
        setError(null);
      }
      try {
        let nextState = providedState ?? (await bridge.getRuntimeState());
        if (generation !== connectGenerationRef.current) return;
        queryClientRegistryRef.current!.prune(nextState.settings.profiles.map((item) => item.id));

        let profile = getEffectiveActiveServerProfile(nextState);
        let token = nextState.activeToken;
        configureClients(profile, token, nextState.activeCredentialSource === "oidc");
        activateQueryClient(profile, token);

        // Keep local settings editable even when the Server probe or authentication fails.
        setRuntimeState(nextState);

        setConnectionStartedAt(performance.now());
        const connected = await connectServer(nextState, bridge, abortController.signal);
        if (generation !== connectGenerationRef.current || abortController.signal.aborted) return;
        setConnectionStartedAt(null);
        bridge.markStartup("probe-end");
        nextState = connected.state;
        profile = getEffectiveActiveServerProfile(nextState);
        token = nextState.activeToken;
        configureClients(profile, token, nextState.activeCredentialSource === "oidc");
        activateQueryClient(profile, token);
        setRuntimeState(nextState);
        let info = connected.info;
        if (!info.initialized && !setupAttempted.current.has(profile.baseUrl)) {
          setupAttempted.current.add(profile.baseUrl);
          if (generation === connectGenerationRef.current) setStatus("setup-required");
          await bridge.openSetup(profile.baseUrl);
          if (generation !== connectGenerationRef.current) return;

          nextState = await bridge.getRuntimeState();
          if (generation !== connectGenerationRef.current) return;
          queryClientRegistryRef.current!.prune(nextState.settings.profiles.map((item) => item.id));

          profile = getEffectiveActiveServerProfile(nextState);
          token = nextState.activeToken;
          activateQueryClient(profile, token);
          setRuntimeState(nextState);
          info = await probeServer(profile, token, abortController.signal);
        }

        let session: AuthSession | null = null;
        if (info.initialized) bridge.markStartup("session-start");
        if (info.initialized && token) {
          session = await readBearerSession(profile, token, abortController.signal);
          if (generation !== connectGenerationRef.current || abortController.signal.aborted) return;
          if (!session) {
            token = null;
            nextState = { ...nextState, activeToken: null };
          }
        }

        if (
          info.initialized &&
          profile.kind === "local" &&
          !token &&
          nextState.activeCredentialSource !== "oidc"
        ) {
          token = await bridge.provisionLocalToken();
          if (generation !== connectGenerationRef.current) return;

          nextState = { ...nextState, activeToken: token };
          session = await readBearerSession(profile, token, abortController.signal);
        }

        if (generation !== connectGenerationRef.current || abortController.signal.aborted) return;
        if (session) bridge.markStartup("session-end");
        // 连接其他 Server 时保留原会话，退出登录或更换账号时清除原账号的会话。
        // Keep sessions across Server switches and retire them on sign-out or account changes.
        const owners = sessionOwners.current;
        const userId = session?.userId ?? null;
        if (owners.has(profile.id) && owners.get(profile.id) !== userId) {
          await executionSessionManager.discardServer(profile.id);
          if (generation !== connectGenerationRef.current) return;
        }
        owners.set(profile.id, userId);
        configureClients(profile, token, nextState.activeCredentialSource === "oidc");
        activateQueryClient(profile, token);

        setRuntimeState(nextState);
        setServerInfo(info);
        setAuthUser(toAuthUser(session));
        setStatus(classifyDesktopConnection(profile, info, token));
      } catch (connectionError) {
        if (generation !== connectGenerationRef.current) return;
        setConnectionStartedAt(null);
        if (connectionError instanceof DOMException && connectionError.name === "AbortError")
          return;
        setStatus("unreachable");
        setError(
          connectionError instanceof Error
            ? connectionError.message
            : "Unable to reach Agw Server.",
        );
      }
    },
    [activateQueryClient],
  );

  React.useEffect(() => {
    void connect();
  }, [connect]);

  React.useEffect(
    () => () => {
      connectAbortRef.current?.abort();
      queryClientRegistryRef.current?.dispose();
    },
    [],
  );

  const saveSettings = React.useCallback(
    async (settings: DesktopSettingsUpdate) => {
      const bridge = window.agwDesktop;
      if (!bridge) return;
      const saved = await bridge.saveSettings(settings);
      if (settings.profiles && runtimeState) {
        for (const previous of runtimeState.settings.profiles) {
          const next = saved.settings.profiles.find(({ id }) => id === previous.id);
          if (next?.baseUrl === previous.baseUrl) continue;
          sessionOwners.current.delete(previous.id);
          await executionSessionManager.discardServer(previous.id);
        }
      }
      // Keep persisted profiles available to the settings UI even when the
      // selected Server cannot be reached by the connection attempt below.
      setRuntimeState(saved);
      queryClientRegistryRef.current!.prune(saved.settings.profiles.map((item) => item.id));
      const previousProfile = runtimeState ? getActiveServerProfile(runtimeState.settings) : null;
      const nextProfile = getActiveServerProfile(saved.settings);
      if (
        previousProfile?.id === nextProfile.id &&
        previousProfile.baseUrl === nextProfile.baseUrl &&
        runtimeState?.activeToken === saved.activeToken
      ) {
        return;
      }
      // 重试期间仍可编辑 Server 地址。Keep the Server address editable while reconnecting.
      void connect(saved);
    },
    [connect, runtimeState],
  );

  const saveAppearance = React.useCallback(
    (appearance: AppearanceSettings) => saveSettings({ appearance }),
    [saveSettings],
  );
  // ThemeProvider 从 extension 状态读取主题；静态导出预渲染阶段没有 window。
  // ThemeProvider reads themes from the extension state; prerendering has no window.
  const extensionHost = React.useMemo(
    () => (typeof window === "undefined" ? null : getExtensionRuntime().host),
    [],
  );

  const saveToken = React.useCallback(
    async (profileId: string, token: string) => {
      const bridge = window.agwDesktop;
      if (!bridge) return;
      await bridge.saveToken(profileId, token);
      await connect();
    },
    [connect],
  );

  const activeProfile = runtimeState ? getEffectiveActiveServerProfile(runtimeState) : null;
  // 通知订阅的 effect 只随 isDesktop 建立一次，经 ref 读取最新的激活 Server。
  const activeProfileIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    activeProfileIdRef.current = activeProfile?.id ?? null;
  }, [activeProfile]);
  const value = React.useMemo<DesktopRuntimeContextValue>(
    () => ({
      isDesktop,
      status,
      connectionStartedAt,
      runtimeState,
      activeProfile,
      serverInfo,
      authUser,
      error,
      refresh: connect,
      saveSettings,
      saveToken,
    }),
    [
      activeProfile,
      authUser,
      connect,
      connectionStartedAt,
      error,
      isDesktop,
      runtimeState,
      saveSettings,
      saveToken,
      serverInfo,
      status,
    ],
  );

  const handleActiveCountChange = React.useCallback(
    (activeCount: number) => {
      if (isDesktop) void window.agwDesktop?.setActiveTaskCount(activeCount);
    },
    [isDesktop],
  );

  return (
    <DesktopRuntimeContext.Provider value={value}>
      <AppearanceProvider appearance={runtimeState?.settings.appearance ?? DEFAULT_APPEARANCE}>
        <ThemeProvider
          appearance={runtimeState?.settings.appearance ?? null}
          save={saveAppearance}
          host={extensionHost}
        >
          <DesktopCodeViewAppearance>
            <QueryClientProvider client={queryClient}>
              <ExecutionPlatformProvider
                serverId={activeProfile?.id ?? "browser"}
                onActiveCountChange={handleActiveCountChange}
              >
                <ConversationImagePlatformProvider
                  onImageContextMenu={isDesktop ? showImageContextMenu : undefined}
                >
                  <MarkdownRendererProvider renderer={TiptapMarkdown}>
                    {children}
                  </MarkdownRendererProvider>
                </ConversationImagePlatformProvider>
              </ExecutionPlatformProvider>
            </QueryClientProvider>
          </DesktopCodeViewAppearance>
        </ThemeProvider>
      </AppearanceProvider>
    </DesktopRuntimeContext.Provider>
  );
}

export function useDesktopRuntime(): DesktopRuntimeContextValue {
  const value = React.useContext(DesktopRuntimeContext);
  if (!value) throw new Error("useDesktopRuntime must be used within DesktopRuntimeProvider.");
  return value;
}

const TURN_NOTIFICATION_TITLE_TIMEOUT_MS = 3_000;

async function resolveTurnNotificationTitle(
  serverId: string,
  projectId: string,
  conversationId: string,
  activeServerId: string | null,
  queryClient: QueryClient | null,
): Promise<string | undefined> {
  if (!activeServerId || serverId !== activeServerId) return undefined;
  const cachedPages = queryClient?.getQueriesData<InfiniteData<ConversationPage>>({
    queryKey: ["project-conversations", projectId],
  });
  for (const [, data] of cachedPages ?? []) {
    const cached = data?.pages
      .flatMap((page) => page.items)
      .find((summary) => summary.conversationId === conversationId);
    if (cached?.title.trim()) return cached.title.trim();
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TURN_NOTIFICATION_TITLE_TIMEOUT_MS);
  try {
    const details = await getProjectConversationDetails(
      projectId,
      conversationId,
      undefined,
      controller.signal,
    );
    return details.title.trim() || undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}
