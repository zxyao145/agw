"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@agw/components/query";
import {
  ALargeSmall,
  AppWindow,
  ArrowLeft,
  Check,
  ChevronDown,
  Cloud,
  Info,
  LoaderCircle,
  MessagesSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Puzzle,
  Server,
  Settings,
  Sparkles,
  Sun,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";

import { apiPost, apiPut, getApiErrorMessage } from "@agw/api";
import {
  AgwLogo,
  APP_ROUTES,
  type AppRoute,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  useTextSelectionGesture,
} from "@agw/components";
import { Popover, PopoverContent, PopoverTrigger } from "@agw/components";
import { buildChatHref, useExecutionActivity } from "@agw/chat";
import { DEFAULT_PROJECT_ID, normalizeProjectTabs, projectListQuery } from "@agw/projects";
import { cn } from "@agw/components";
import { useDesktopTheme } from "../appearance/theme-provider";
import { useExtensionRuntime } from "../extensions/extension-host-provider";
import { DEFAULT_WORKSPACE_LAYOUT } from "../extensions/workspace-layout-store";
import { useDesktopRuntime } from "../runtime-provider";
import { buildSettingsHref, getDesktopChatReturnHref } from "./app-shell-routing";
import { STATUS_LABEL, StatusDot } from "./execution-status-dot";
import { ProjectIcon, ProjectIconMenu } from "./project-icon";
import { DesktopProjectPicker, type DesktopProjectCreateInput } from "./project-picker";
import { useHorizontalTabDrag } from "./use-horizontal-tab-drag";
import { useHorizontalTabWheel } from "./use-horizontal-tab-wheel";

const noSubscription = () => () => undefined;

const titlebarMenuClass =
  "agw-titlebar-control h-7 cursor-pointer text-13 font-normal text-muted-foreground has-[>svg]:px-2 hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";

type SettingsNavItem = { href: string; label: string; icon: LucideIcon };

// The renderer is a static export, so its hrefs carry a trailing slash.
// renderer 是静态导出，因此 href 带结尾斜杠。
function settingsItem(
  route: AppRoute,
  overrides: Partial<Omit<SettingsNavItem, "href">> = {},
): SettingsNavItem {
  return {
    href: `${route.href}/`,
    label: overrides.label ?? route.title,
    icon: overrides.icon ?? route.icon,
  };
}

const SETTINGS_GROUPS: ReadonlyArray<{
  label: string;
  items: SettingsNavItem[];
}> = [
  {
    label: "Desktop",
    items: [
      { href: "/settings/appearance/", label: "Appearance", icon: ALargeSmall },
      { href: "/extensions/", label: "Extensions", icon: Puzzle },
    ],
  },
  {
    label: "Operations",
    items: [
      settingsItem(APP_ROUTES.dashboard, { label: "Overview" }),
      settingsItem(APP_ROUTES.executionTraces),
    ],
  },
  { label: "Workspace", items: [settingsItem(APP_ROUTES.projects)] },
  {
    label: "AI runtime",
    items: [APP_ROUTES.agents, APP_ROUTES.agentflows, APP_ROUTES.providers, APP_ROUTES.models].map(
      (route) => settingsItem(route),
    ),
  },
  {
    label: "Capabilities",
    items: [
      settingsItem(APP_ROUTES.userMemory),
      { href: "/tools/", label: "Tools", icon: Wrench },
      settingsItem(APP_ROUTES.skills),
      settingsItem(APP_ROUTES.mcpToolServers, { label: "MCP servers" }),
      settingsItem(APP_ROUTES.integrations),
    ],
  },
  {
    label: "Others",
    items: [
      settingsItem(APP_ROUTES.quickPrompts, { icon: Sparkles }),
      settingsItem(APP_ROUTES.importExport),
      settingsItem(APP_ROUTES.settings, { label: "Servers", icon: Server }),
      { href: "/settings/#window", label: "Window", icon: AppWindow },
      { href: "/settings/#about", label: "About", icon: Info },
    ],
  },
];

/** 在浅色与深色之间切换并保存 Mode；System 在 Appearance 页面选择。Toggles light and dark; System is on the Appearance page. */
function ThemeButton() {
  const { kind, setMode } = useDesktopTheme();
  const isDark = kind === "dark";
  return (
    <button
      type="button"
      className="agw-titlebar-button"
      aria-label={isDark ? "Use light theme" : "Use dark theme"}
      onClick={() =>
        setMode(isDark ? "light" : "dark").catch((error: unknown) =>
          toast.error(
            error instanceof Error ? error.message : "Unable to save appearance settings",
          ),
        )
      }
    >
      {isDark ? <Sun /> : <Moon />}
    </button>
  );
}

function ChatShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const desktop = useDesktopRuntime();
  const activity = useExecutionActivity();
  const { pointerHandlers, preventSelectionClick } = useTextSelectionGesture();
  const [serverPickerOpen, setServerPickerOpen] = React.useState(false);
  const extensionHost = useExtensionRuntime()?.host ?? null;
  const layoutStore = extensionHost?.layout ?? null;
  const sidebarVisible = React.useSyncExternalStore(
    layoutStore?.subscribe ?? noSubscription,
    () => (layoutStore?.getSnapshot() ?? DEFAULT_WORKSPACE_LAYOUT).sidebarVisible,
    () => DEFAULT_WORKSPACE_LAYOUT.sidebarVisible,
  );
  const projectTabsRef = React.useRef<HTMLElement>(null);
  const activeProjectId = searchParams.get("projectId") ?? DEFAULT_PROJECT_ID;
  const chatReturnHref = buildChatHref("/desktop/chat", {
    projectId: activeProjectId,
    conversationId: null,
  });
  const settingsHref = buildSettingsHref("/settings/appearance/", chatReturnHref);
  const serverId = desktop.activeProfile?.id ?? "browser";
  const runtimeSettings = desktop.runtimeState?.settings;
  const serverProfiles = runtimeSettings?.profiles ?? [];
  const activeServerId = runtimeSettings?.activeServerId ?? serverId;
  const projectsQuery = useQuery(projectListQuery);
  const receivedInput = React.useRef(false);
  React.useEffect(() => {
    if (projectsQuery.isSuccess) window.agwDesktop?.markStartup("projects-ready");
  }, [projectsQuery.isSuccess]);
  const projects = projectsQuery.data ?? [];
  const loadedProjectIds = projects.map((project) => project.id);
  const storedTabs = desktop.runtimeState?.settings.projectTabsByServer[serverId] ?? [];
  const [browserTabs, setBrowserTabs] = React.useState<string[]>([DEFAULT_PROJECT_ID]);

  useHorizontalTabWheel(projectTabsRef);

  React.useEffect(() => {
    if (desktop.isDesktop) return;
    try {
      const stored = JSON.parse(localStorage.getItem("agw.project-tabs") ?? "[]") as string[];
      setBrowserTabs(stored);
    } catch {
      setBrowserTabs([DEFAULT_PROJECT_ID]);
    }
  }, [desktop.isDesktop]);

  const projectIds = projectsQuery.data
    ? loadedProjectIds
    : [...new Set([...storedTabs, ...browserTabs, activeProjectId])];

  const tabs = React.useMemo(
    () =>
      normalizeProjectTabs(
        desktop.isDesktop ? storedTabs : browserTabs,
        projectIds,
        activeProjectId,
      ),
    [activeProjectId, browserTabs, desktop.isDesktop, projectIds, storedTabs],
  );

  const persistTabs = React.useCallback(
    (nextTabs: string[]) => {
      if (desktop.isDesktop && desktop.runtimeState) {
        void desktop.saveSettings({
          projectTabsByServer: {
            [serverId]: nextTabs,
          },
        });
      } else {
        setBrowserTabs(nextTabs);
        localStorage.setItem("agw.project-tabs", JSON.stringify(nextTabs));
      }
    },
    [desktop, serverId],
  );

  const projectTabDrag = useHorizontalTabDrag(tabs.slice(1), (projectId, index) => {
    const nextTabs = tabs.filter((id) => id !== projectId);
    nextTabs.splice(index + 1, 0, projectId);
    persistTabs(nextTabs);
  });

  React.useEffect(() => {
    const source = desktop.isDesktop ? storedTabs : browserTabs;
    if (projects.length > 0 && JSON.stringify(source) !== JSON.stringify(tabs)) persistTabs(tabs);
  }, [browserTabs, desktop.isDesktop, persistTabs, projects.length, storedTabs, tabs]);

  const projectById = React.useMemo(() => {
    const byId = new Map(projects.map((project) => [project.id, project]));
    const builtIn = projects.find(
      (project) => project.type === 1 && project.name === "default-built-in",
    );
    if (builtIn) byId.set(DEFAULT_PROJECT_ID, builtIn);
    return byId;
  }, [projects]);

  const changeProjectIcon = async (projectId: string, icon: string | null) => {
    await apiPut("/api/projects/icon", { body: { projectId, icon } });
    queryClient.setQueryData(projectListQuery.queryKey, (current) =>
      current?.map((project) => (project.id === projectId ? { ...project, icon } : project)),
    );
    void queryClient.invalidateQueries({ queryKey: projectListQuery.queryKey, exact: true });
  };

  // 切换 Server 或进入 Settings 时确认全部未保存修改。
  // Switching Server or entering Settings confirms all unsaved changes.
  const afterUnsavedConfirmed = (action: () => void) => {
    if (!extensionHost?.hasUnsavedChanges()) {
      action();
      return;
    }
    void extensionHost.confirmDiscardUnsaved().then((confirmed) => {
      if (confirmed) action();
    });
  };
  const confirmSettingsLink = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!extensionHost?.hasUnsavedChanges()) return;
    event.preventDefault();
    afterUnsavedConfirmed(() => router.push(settingsHref));
  };

  const closeTab = async (projectId: string) => {
    const status = activity.getProjectStatus(projectId);
    if (
      ["running", "waiting-approval", "detached"].includes(status) &&
      !window.confirm("This Project has a task running in the background. Close its tab anyway?")
    ) {
      return;
    }
    const scope = { serverId, projectId };
    if (extensionHost && !(await extensionHost.confirmDiscardScope(scope))) return;
    extensionHost?.releaseScope(scope);
    const nextTabs = tabs.filter((id) => id !== projectId);
    persistTabs(nextTabs);
    if (activeProjectId === projectId) {
      router.push(
        buildChatHref("/desktop/chat", {
          projectId: DEFAULT_PROJECT_ID,
          conversationId: null,
        }),
      );
    }
  };

  const openProject = (projectId: string) => {
    const availableProjectIds = projectIds.includes(projectId)
      ? projectIds
      : [...projectIds, projectId];
    const nextTabs = normalizeProjectTabs(tabs, availableProjectIds, projectId);
    persistTabs(nextTabs);
    router.push(buildChatHref("/desktop/chat", { projectId, conversationId: null }));
  };

  const createProject = async ({ name, workspace }: DesktopProjectCreateInput) => {
    const created = await apiPost("/api/projects", {
      body: {
        name,
        description: null,
        workspace,
        extraSetting: null,
        tools: [],
        mcpToolServerIds: [],
        skillIds: [],
        connectionIds: [],
        environmentVariables: {},
      },
    });

    if (!created) throw new Error("The Server did not return the created project.");
    queryClient.setQueryData(projectListQuery.queryKey, (currentProjects) => [
      created,
      ...(currentProjects ?? projects).filter((project) => project.id !== created.id),
    ]);
    openProject(created.id);
    toast.success(`Project "${created.name}" created`);
    void queryClient.invalidateQueries({ queryKey: projectListQuery.queryKey, exact: true });
  };

  const switchServer = (nextServerId: string) => {
    setServerPickerOpen(false);
    if (!runtimeSettings || nextServerId === runtimeSettings.activeServerId) return;
    router.replace(
      buildChatHref("/desktop/chat", {
        projectId: DEFAULT_PROJECT_ID,
        conversationId: null,
      }),
    );
    void desktop.saveSettings({ activeServerId: nextServerId });
  };

  const platform = desktop.runtimeState?.platform ?? "browser";
  const hasBackgroundConversations = tabs.some((id) => activity.getProjectStatus(id) !== "idle");
  return (
    <div className="agw-app-shell">
      <header className={cn("agw-titlebar", `platform-${platform}`)}>
        <button
          type="button"
          className="agw-titlebar-button agw-titlebar-control"
          title={sidebarVisible ? "Hide sidebar" : "Show sidebar"}
          aria-label={sidebarVisible ? "Hide sidebar" : "Show sidebar"}
          aria-expanded={sidebarVisible}
          onClick={() => layoutStore?.setSidebarVisible(!sidebarVisible)}
        >
          {sidebarVisible ? <PanelLeftClose /> : <PanelLeftOpen />}
        </button>
        <nav
          ref={projectTabsRef}
          className="agw-project-tabs"
          aria-label="Open projects"
          onDragOver={projectTabDrag.over}
          onDragLeave={projectTabDrag.leave}
          onDrop={projectTabDrag.drop}
          onDragEnd={projectTabDrag.end}
        >
          <div className="agw-project-tab-list">
            {tabs.map((projectId, index) => {
              const project = projectById.get(projectId);
              const name = project?.name ?? projectId;
              const status = activity.getProjectStatus(projectId);
              const movable = projectId !== DEFAULT_PROJECT_ID;
              const reorderIndex = index - 1;
              return (
                <ProjectIconMenu
                  key={`${serverId}:${projectId}`}
                  name={name}
                  icon={project?.icon}
                  onChange={(icon) => changeProjectIcon(project?.id ?? projectId, icon)}
                >
                  <div
                    className={cn(
                      "agw-project-tab",
                      activeProjectId === projectId && "is-active",
                      movable && projectTabDrag.insertionIndex === reorderIndex && "insert-before",
                      movable &&
                        index === tabs.length - 1 &&
                        projectTabDrag.insertionIndex === index &&
                        "insert-after",
                    )}
                    data-tab-reorder-index={movable ? reorderIndex : undefined}
                    draggable={movable}
                    onDragStart={
                      movable
                        ? (event) => projectTabDrag.start(event, projectId, reorderIndex)
                        : undefined
                    }
                  >
                    <Link
                      className="agw-project-tab-link select-none"
                      aria-label={movable ? undefined : name}
                      title={movable ? undefined : name}
                      href={buildChatHref("/desktop/chat", {
                        projectId,
                        conversationId: null,
                      })}
                      draggable={false}
                    >
                      <ProjectIcon icon={project?.icon} builtIn={!movable} status={status} />
                      {movable ? (
                        <span className="agw-project-tab-title" data-title={name}>
                          {name}
                        </span>
                      ) : null}
                    </Link>
                    {movable ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="agw-project-tab-close size-5 cursor-pointer"
                        aria-label={`Close ${projectId}`}
                        onClick={() => void closeTab(projectId)}
                      >
                        <X />
                      </Button>
                    ) : null}
                  </div>
                </ProjectIconMenu>
              );
            })}
          </div>
          <DesktopProjectPicker
            projects={projects}
            activeProjectId={activeProjectId}
            isLoading={projectsQuery.isLoading}
            errorMessage={projectsQuery.isError ? getApiErrorMessage(projectsQuery.error) : null}
            onSelect={openProject}
            onCreate={createProject}
          />
        </nav>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={cn("agw-task-button", titlebarMenuClass)}
              title="Background conversations"
            >
              {activity.activeCount > 0 ? (
                <LoaderCircle className="animate-spin text-(--agw-status-running)" />
              ) : (
                <MessagesSquare />
              )}
              <span className="agw-task-label">Conversations</span>
              {activity.activeCount > 0 ? (
                <span className="agw-task-count text-xs font-medium tabular-nums">
                  {activity.activeCount}
                </span>
              ) : null}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="agw-task-menu w-64">
            <DropdownMenuLabel>Background conversations</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {hasBackgroundConversations ? (
              tabs
                .filter((id) => activity.getProjectStatus(id) !== "idle")
                .map((id) => (
                  <DropdownMenuItem key={id} asChild>
                    <Link
                      href={buildChatHref("/desktop/chat", {
                        projectId: id,
                        conversationId: null,
                      })}
                    >
                      <StatusDot status={activity.getProjectStatus(id)} />
                      <span className="flex-1 truncate">{projectById.get(id)?.name ?? id}</span>
                      <span className="text-xs text-muted-foreground">
                        {STATUS_LABEL[activity.getProjectStatus(id)]}
                      </span>
                    </Link>
                  </DropdownMenuItem>
                ))
            ) : (
              <DropdownMenuItem disabled>No background conversations</DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        <Popover open={serverPickerOpen} onOpenChange={setServerPickerOpen}>
          <PopoverTrigger asChild>
            <Button
              {...pointerHandlers}
              type="button"
              variant="ghost"
              size="sm"
              className={cn("agw-server-pill", titlebarMenuClass)}
              aria-label="Switch server"
              onClick={preventSelectionClick}
            >
              <span className={cn("agw-server-state", desktop.status === "ready" && "is-online")} />
              <span className="max-w-32 truncate select-text" data-selectable-text>
                {desktop.activeProfile?.name ?? "Localhost"}
              </span>
              <ChevronDown className="size-3" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={8}
            className="agw-server-picker w-80 rounded-lg p-0 shadow-md"
          >
            <div className="agw-picker-header">
              <div>
                <div className="agw-picker-heading">Switch server</div>
                <div className="agw-picker-description">Choose where Desktop connects</div>
              </div>
            </div>
            <div
              className="agw-picker-list max-h-80 overflow-y-auto agw-scrollbar p-2"
              role="listbox"
              aria-label="Servers"
            >
              {serverProfiles.map((profile) => {
                const active = profile.id === activeServerId;
                const ProfileIcon = profile.kind === "remote" ? Cloud : Server;
                return (
                  <Button
                    key={profile.id}
                    variant="ghost"
                    type="button"
                    role="option"
                    aria-selected={active}
                    className="agw-picker-option h-auto w-full px-2 text-left focus-visible:ring-inset"
                    onClick={() => afterUnsavedConfirmed(() => switchServer(profile.id))}
                  >
                    <span className="agw-picker-icon">
                      <ProfileIcon className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="agw-picker-title">{profile.name}</span>
                      <span className="agw-picker-description">{profile.baseUrl}</span>
                    </span>
                    <span className="agw-picker-check">
                      {active ? <Check className="size-4" /> : null}
                    </span>
                  </Button>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
        <span className="agw-titlebar-control">
          <ThemeButton />
        </span>
        <Link
          href={settingsHref}
          onClick={confirmSettingsLink}
          className="agw-titlebar-button agw-titlebar-control"
          aria-label="Settings"
        >
          <Settings />
        </Link>
      </header>
      <main
        className="agw-chat-workspace"
        onInputCapture={(event) => {
          if (
            !receivedInput.current &&
            event.target instanceof HTMLTextAreaElement &&
            event.target.matches('.agw-chat-tab textarea[role="combobox"]')
          ) {
            receivedInput.current = true;
            window.agwDesktop?.markStartup("first-input");
          }
        }}
      >
        {children}
      </main>
    </div>
  );
}

function SettingsShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const desktop = useDesktopRuntime();
  const platform = desktop.runtimeState?.platform ?? "browser";
  const chatReturnHref = getDesktopChatReturnHref(searchParams.get("returnTo"));
  const [hash, setHash] = React.useState("");
  React.useEffect(() => {
    const updateHash = () => setHash(window.location.hash);
    updateHash();
    window.addEventListener("hashchange", updateHash);
    return () => window.removeEventListener("hashchange", updateHash);
  }, []);
  return (
    <div className="agw-app-shell">
      <header className={cn("agw-titlebar agw-settings-titlebar", `platform-${platform}`)}>
        <Link href={chatReturnHref} className="agw-back-button agw-titlebar-control ml-0 pl-0">
          <ArrowLeft />
          <span>Back to chat</span>
        </Link>
        <span className="agw-titlebar-spacer" />
        <span className="agw-titlebar-control">
          <ThemeButton />
        </span>
      </header>
      <div className="agw-settings-workspace">
        <aside className="agw-settings-nav overflow-y-auto agw-scrollbar">
          <AgwLogo
            className="agw-settings-nav-heading"
            markClassName="size-8"
            labelClassName="tracking-tight"
          />
          {SETTINGS_GROUPS.map((group) => (
            <section className="agw-settings-nav-group" key={group.label}>
              <h2 className="agw-settings-nav-label">{group.label}</h2>
              {group.items.map((item) => {
                const [rawHrefPath, hrefHash] = item.href.split("#");
                const hrefPath = rawHrefPath.replace(/\/$/u, "");
                const active =
                  hrefPath === "/settings"
                    ? pathname === "/settings" && (hrefHash ? hash === `#${hrefHash}` : !hash)
                    : pathname === hrefPath || pathname.startsWith(`${hrefPath}/`);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={buildSettingsHref(item.href, chatReturnHref)}
                    className={cn("agw-settings-nav-item", active && "is-active")}
                    aria-current={active ? "page" : undefined}
                  >
                    <Icon />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </section>
          ))}
        </aside>
        <main className="agw-settings-main overflow-y-auto agw-scrollbar" data-page={pathname}>
          {children}
        </main>
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const normalizedPathname = pathname.replace(/\/+$/u, "");
  return normalizedPathname === "/desktop/chat" ? (
    <ChatShell>{children}</ChatShell>
  ) : (
    <SettingsShell>{children}</SettingsShell>
  );
}
