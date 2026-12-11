import "./styles.css";

import {
  Button,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@agw/components";
import {
  defineView,
  type ContextProject,
  type ContextTarget,
  type Disposable,
  type ExtensionApi,
} from "@agw/extension-sdk";
import { useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";

import { readPreferences, savePreferences, useServerProfileId } from "./preferences";

function Settings({ api }: { api: ExtensionApi }) {
  const serverId = useServerProfileId(api);
  const [options, setOptions] = useState<{
    serverId: string;
    projects: ContextProject[];
    agents: ContextTarget[];
  } | null>(null);
  const [projectId, setProjectId] = useState("");
  const [agentId, setAgentId] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!serverId) return;
    let active = true;
    void Promise.all([
      api.context.listProjects(),
      api.context.listTargets(),
      readPreferences(api, serverId),
    ]).then(
      ([projects, targets, saved]) => {
        if (!active) return;
        const agents = targets.filter((target) => target.type === "agent");
        setOptions({ serverId, projects, agents });
        setProjectId(
          projects.find((project) => project.id === saved?.projectId)?.id ??
            (projects.length === 1 ? projects[0].id : ""),
        );
        setAgentId(agents.find((agent) => agent.id === saved?.agentId)?.id ?? "");
        setStatus("");
        setError("");
      },
      (failure: unknown) => {
        if (active) setError(failure instanceof Error ? failure.message : String(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [api, serverId]);

  const current = options?.serverId === serverId ? options : null;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const agent = current?.agents.find((item) => item.id === agentId);
    if (!projectId || !agent || saving || api.context.get().server.id !== serverId) return;
    setSaving(true);
    setError("");
    setStatus("");
    try {
      await savePreferences(api, serverId, {
        projectId,
        agentId,
        agentName: agent.displayName ?? agent.name,
      });
      if (api.context.get().server.id === serverId) setStatus("已保存");
    } catch (failure) {
      if (api.context.get().server.id === serverId)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="grid max-w-md gap-4 p-4 text-foreground">
      <h1 className="text-base font-semibold">悬浮翻译</h1>
      <form className="grid gap-3" onSubmit={(event) => void save(event)}>
        <div className="grid gap-1.5">
          <Label htmlFor="translator-project">执行项目</Label>
          <Select
            value={projectId}
            onValueChange={(id) => {
              if (!id) return;
              setProjectId(id);
              setStatus("");
            }}
            disabled={saving || !current?.projects.length}
          >
            <SelectTrigger id="translator-project" size="sm" className="w-full">
              <SelectValue placeholder="选择项目" />
            </SelectTrigger>
            <SelectContent>
              {current?.projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="translator-agent">翻译 Agent</Label>
          <Select
            value={agentId}
            onValueChange={(id) => {
              if (!id) return;
              setAgentId(id);
              setStatus("");
            }}
            disabled={saving || !current?.agents.length}
          >
            <SelectTrigger id="translator-agent" size="sm" className="w-full">
              <SelectValue placeholder="选择 Agent" />
            </SelectTrigger>
            <SelectContent>
              {current?.agents.map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.displayName ?? agent.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        {current && (!current.projects.length || !current.agents.length) && (
          <p className="text-sm text-muted-foreground">请在当前 Server 中添加项目和 Agent。</p>
        )}
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={saving || !current || !projectId || !agentId}>
            保存配置
          </Button>
          <span className="text-xs text-muted-foreground" role="status">
            {status}
          </span>
        </div>
      </form>
    </main>
  );
}

const container = document.getElementById("root");
if (!container) throw new Error("The translator settings view is missing its root element.");
const root = createRoot(container);
let theme: Disposable | undefined;

defineView({
  onLoad(api) {
    theme = api.theme.apply();
    root.render(<Settings api={api} />);
  },
  onUnload() {
    root.unmount();
    theme?.dispose();
  },
});
