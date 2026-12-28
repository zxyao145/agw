import * as React from "react";
import type { ContextProject, ContextTarget, ExtensionApi } from "@agw/extension-sdk";
import { Button, Tabs, TabsList, TabsTrigger } from "@agw/extension-sdk/ui";
import { CircleHelp, ListTodo, RefreshCw } from "lucide-react";

import { cx, ErrorBanner, HowItWorks } from "./components";
import { matterStatus } from "./matter-status";
import { MattersView } from "./matters-view";
import { RulesView } from "./rules-view";
import { createTaskPilotApi, type TaskPilotApi } from "./server-api";
import type { TaskPilotMatterSummary, TaskPilotRuleSummary } from "./types";

type Section = "matters" | "rules";

/** 视图共用的上下文。Context shared by the views. */
export type TaskPilotViewContext = {
  api: TaskPilotApi;
  extension: ExtensionApi;
  rules: TaskPilotRuleSummary[];
  matters: TaskPilotMatterSummary[];
  projects: ContextProject[];
  targets: ContextTarget[];
  /** 成功执行一次修改后递增，视图据此重新加载详情。Increases after each successful change or refresh; views reload details. */
  revision: number;
  busy: boolean;
  /** 执行修改：成功时提示并刷新，失败时显示错误并返回 null。Runs a change: notifies and refreshes on success, shows the error and returns null on failure. */
  run: <T>(successMessage: string, operation: () => Promise<T>) => Promise<T | null>;
  confirm: (message: string, confirmLabel: string) => Promise<boolean>;
  showError: (error: unknown) => void;
};

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function TaskPilotApp({
  extension,
  visible,
}: {
  extension: ExtensionApi;
  visible: boolean;
}) {
  const api = React.useMemo(() => createTaskPilotApi(extension), [extension]);
  const context = extension.context;
  const [section, setSection] = React.useState<Section>("matters");
  const [guideOpen, setGuideOpen] = React.useState(false);
  const [rules, setRules] = React.useState<TaskPilotRuleSummary[]>([]);
  const [matters, setMatters] = React.useState<TaskPilotMatterSummary[]>([]);
  const [ruleId, setRuleId] = React.useState<string>();
  const listRequest = React.useRef(0);
  const [projects, setProjects] = React.useState<ContextProject[]>([]);
  const [targets, setTargets] = React.useState<ContextTarget[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [revision, setRevision] = React.useState(0);
  const [newRuleRequest, setNewRuleRequest] = React.useState(0);

  const showError = React.useCallback((value: unknown) => setError(errorText(value)), []);

  const refreshContextOptions = React.useCallback(async () => {
    const [nextProjects, nextTargets] = await Promise.all([
      context.listProjects(),
      context.listTargets(),
    ]);
    setProjects(nextProjects);
    setTargets(nextTargets);
  }, [context]);

  React.useEffect(() => {
    const subscription = context.onDidChange(() => {
      void refreshContextOptions().catch(showError);
    });
    void refreshContextOptions().catch(showError);
    return () => subscription.dispose();
  }, [context, refreshContextOptions, showError]);

  const listMatters = React.useCallback(() => api.listMatters(ruleId), [api, ruleId]);
  const refreshLists = React.useCallback(async () => {
    const request = ++listRequest.current;
    const [nextRules, nextMatters] = await Promise.all([api.listRules(), listMatters()]);
    if (request !== listRequest.current) return;
    setRules(nextRules);
    if (ruleId && !nextRules.some((rule) => rule.id === ruleId)) setRuleId(undefined);
    setMatters(nextMatters);
    setRevision((current) => current + 1);
  }, [api, listMatters, ruleId]);

  React.useEffect(() => {
    if (!visible) return;
    let mounted = true;
    void refreshLists()
      .catch((value: unknown) => {
        if (mounted) showError(value);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [visible, refreshLists, showError]);

  React.useEffect(() => {
    if (!visible || section !== "matters" || loading || refreshing || busy) return;

    // 后台轮次会改变事项状态。等待上次请求结束后再查询。
    // Background rounds change matter status. Wait for each request before polling again.
    let cancelled = false;
    let timer = window.setTimeout(poll, 3000);
    async function poll() {
      try {
        const request = listRequest.current;
        const next = await listMatters();
        if (!cancelled && request === listRequest.current) setMatters(next);
      } catch (value) {
        if (!cancelled) showError(value);
      } finally {
        if (!cancelled) timer = window.setTimeout(poll, 3000);
      }
    }
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [visible, listMatters, section, loading, refreshing, busy, showError]);

  const refresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshLists();
    } catch (value) {
      showError(value);
    } finally {
      setRefreshing(false);
    }
  }, [refreshLists, showError]);

  const run = React.useCallback(
    async <T,>(successMessage: string, operation: () => Promise<T>): Promise<T | null> => {
      setBusy(true);
      setError(null);
      try {
        const result = await operation();
        extension.ui.notify({ type: "success", message: successMessage });
        try {
          await refreshLists();
        } catch (value) {
          setError(`The change was saved, but reloading failed: ${errorText(value)}`);
        }
        return result;
      } catch (value) {
        const message = errorText(value);
        setError(message);
        extension.ui.notify({ type: "error", message });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [extension, refreshLists],
  );

  const confirm = React.useCallback(
    async (message: string, confirmLabel: string) =>
      (await extension.dialog.showMessageBox({
        type: "warning",
        message,
        buttons: ["Keep", confirmLabel],
        defaultId: 0,
        cancelId: 0,
      })) === 1,
    [extension],
  );

  const view: TaskPilotViewContext = {
    api,
    extension,
    rules,
    matters,
    projects,
    targets,
    revision,
    busy,
    run,
    confirm,
    showError,
  };
  const activeRules = rules.filter((rule) => !rule.deletedAt);
  const attentionCount = matters.filter(
    (matter) => matterStatus(matter).group === "attention",
  ).length;
  const createRule = () => {
    setSection("rules");
    setGuideOpen(false);
    setNewRuleRequest((current) => current + 1);
  };

  return (
    <div className="flex h-screen min-h-0 flex-col bg-background text-sm text-foreground">
      <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <ListTodo className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="text-sm font-semibold">TaskPilot</h1>
        </div>
        <Tabs value={section} onValueChange={(value) => setSection(value as Section)}>
          <TabsList className="h-8">
            <TabsTrigger value="matters" className="h-6 gap-1.5 px-2.5 text-xs">
              Matters
              {attentionCount > 0 ? (
                <span
                  className="rounded-full bg-amber-500/15 px-1.5 text-[11px] text-amber-700 tabular-nums dark:text-amber-400"
                  aria-label={`${attentionCount} need you`}
                >
                  {attentionCount}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="rules" className="h-6 gap-1.5 px-2.5 text-xs">
              Rules
              <span className="text-muted-foreground tabular-nums">{activeRules.length}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs"
            aria-expanded={guideOpen}
            onClick={() => setGuideOpen((current) => !current)}
          >
            <CircleHelp />
            How it works
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7"
            aria-label="Refresh"
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshCw className={cx(refreshing && "animate-spin")} />
          </Button>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onDismiss={() => setError(null)} /> : null}

      {guideOpen ? (
        <div className="shrink-0 border-b border-border bg-muted/40 px-4 py-3">
          <HowItWorks />
        </div>
      ) : null}

      <main className="min-h-0 flex-1">
        {loading ? (
          <p role="status" className="px-4 py-6 text-muted-foreground">
            Loading TaskPilot…
          </p>
        ) : section === "matters" ? (
          <MattersView
            view={view}
            ruleId={ruleId}
            onRuleChange={(id) => {
              if (id === ruleId) return;
              setMatters([]);
              setLoading(true);
              setRuleId(id);
            }}
            onCreateRule={createRule}
          />
        ) : (
          <RulesView view={view} newRuleRequest={newRuleRequest} />
        )}
      </main>
    </div>
  );
}
