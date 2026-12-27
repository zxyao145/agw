import type { ExtensionApi } from "@agw/extension-sdk";
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@agw/extension-sdk/ui";
import { MessagesSquare, Plus, Search, Send, Trash2, UserRound } from "lucide-react";
import { useEffect, useState, type MouseEvent } from "react";

type FeishuAppMode = "Webhook" | "App";
type TargetKind = "Chat" | "User";

const OPEN_DOMAINS = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
} as const;

interface FeishuApp {
  id: string;
  name: string;
  mode: FeishuAppMode;
  openDomain: string;
  hasWebhookUrl: boolean;
  hasWebhookSecret: boolean;
  appId: string | null;
  hasAppSecret: boolean;
  maxUserTargets: number;
  version: number;
  connectionStatus: string;
  lastError?: string | null;
}

interface Chat {
  receiveId: string;
  name: string;
}

interface FeishuTarget extends Chat {
  id: string;
  kind: TargetKind;
}

interface ApiEnvelope<T> {
  code: number;
  title?: string;
  data?: T;
}

export function FeishuSettings({ api }: { api: ExtensionApi }) {
  const [apps, setApps] = useState<FeishuApp[] | null>(null);
  const [selected, setSelected] = useState<FeishuApp | null>(null);
  const [targets, setTargets] = useState<FeishuTarget[]>([]);
  const [discovered, setDiscovered] = useState<Chat[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The request failed.");
    } finally {
      setBusy(false);
    }
  }

  function loadTargets(app: FeishuApp) {
    return request<FeishuTarget[]>(api, "targets/list", { query: { appId: app.id } });
  }

  async function selectApp(app: FeishuApp | null) {
    const destinations = app ? await loadTargets(app) : [];
    setSelected(app);
    setTargets(destinations);
    setDiscovered([]);
  }

  async function loadApps(id?: string) {
    const items = await request<FeishuApp[]>(api, "apps/list");
    await selectApp(items.find((app) => app.id === id) ?? items[0] ?? null);
    setApps(items);
  }

  useEffect(() => {
    void run(() => loadApps());
  }, [api]);

  async function saveApp(form: FormData) {
    const saved = await request<FeishuApp>(api, selected ? "apps/update" : "apps/create", {
      method: "POST",
      body: { ...Object.fromEntries(form), id: selected?.id, version: selected?.version },
    });
    await loadApps(saved.id);
    api.ui.notify({ type: "success", message: "Application saved." });
  }

  async function deleteApp(app: FeishuApp) {
    const choice = await api.dialog.showMessageBox({
      type: "warning",
      message: `Delete ${app.name} and all its destinations?`,
      buttons: ["Delete", "Cancel"],
      defaultId: 1,
    });
    if (choice !== 0) return;
    await request(api, "apps/delete", {
      method: "POST",
      body: { id: app.id, version: app.version },
    });
    await loadApps();
  }

  async function verifyApp(app: FeishuApp) {
    const result = await request<{ valid: boolean; error?: string }>(api, "apps/verify", {
      method: "POST",
      body: { appId: app.id },
    });
    if (!result.valid) throw new Error(result.error ?? "Feishu rejected the credentials.");
    api.ui.notify({ type: "success", message: "Credentials verified." });
  }

  async function discoverChats(app: FeishuApp) {
    const chats = await request<Chat[]>(api, "targets/discover", { query: { appId: app.id } });
    setDiscovered(chats);
    if (!chats.length) api.ui.notify({ type: "info", message: "No chats found." });
  }

  async function saveTarget(app: FeishuApp, form: FormData) {
    await request(api, "targets/save", {
      method: "POST",
      body: { appId: app.id, ...Object.fromEntries(form) },
    });
    setTargets(await loadTargets(app));
    setDiscovered([]);
  }

  async function removeTarget(app: FeishuApp, target: FeishuTarget) {
    const choice = await api.dialog.showMessageBox({
      type: "warning",
      message: `Remove ${target.name} from destinations?`,
      detail:
        target.kind === "User" ? "This user will lose access to pending questions." : undefined,
      buttons: ["Remove", "Cancel"],
      defaultId: 1,
    });
    if (choice !== 0) return;
    await request(api, "targets/delete", {
      method: "POST",
      body: { appId: app.id, id: target.id },
    });
    setTargets(await loadTargets(app));
  }

  async function testSend(app: FeishuApp, target: FeishuTarget) {
    const choice = await api.dialog.showMessageBox({
      message: `Send a test message to ${target.name}?`,
      buttons: ["Send", "Cancel"],
    });
    if (choice !== 0) return;
    await request(api, "test-send", {
      method: "POST",
      body: { appId: app.id, targetId: target.id },
    });
    api.ui.notify({ type: "success", message: `Test message sent to ${target.name}.` });
  }

  if (!apps) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
        {error ? (
          <>
            <p role="alert" className="text-destructive">
              {error}
            </p>
            <Button variant="outline" size="sm" onClick={() => void run(() => loadApps())}>
              Retry
            </Button>
          </>
        ) : (
          <p>Loading applications…</p>
        )}
      </div>
    );
  }

  return (
    <main className="mx-auto grid max-w-5xl gap-4 px-5 py-4 text-sm" aria-busy={busy}>
      {error && (
        <p className="wrap-anywhere text-destructive" role="alert">
          {error}
        </p>
      )}
      <section aria-labelledby="application-heading">
        <ApplicationForm
          key={selected ? `${selected.id}-${selected.version}` : "new"}
          app={selected}
          apps={apps}
          busy={busy}
          onSelect={(app) => void run(() => selectApp(app))}
          onSave={(values) => void run(() => saveApp(values))}
          onVerify={selected ? () => void run(() => verifyApp(selected)) : undefined}
          onDelete={selected ? () => void run(() => deleteApp(selected)) : undefined}
        />
      </section>
      {selected && <hr className="my-6 border-border" />}
      {selected && (
        <section className="grid gap-3" aria-labelledby="destinations-heading">
          <div className="section-heading">
            <h2 id="destinations-heading" className="font-semibold">
              Destinations
            </h2>
            {selected.mode === "App" && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void run(() => discoverChats(selected))}
              >
                <Search /> Discover chats
              </Button>
            )}
          </div>
          {targets.length > 0 && (
            <ul className="divide-y rounded-lg border">
              {targets.map((target) => {
                const Icon = target.kind === "User" ? UserRound : MessagesSquare;
                return (
                  <li key={target.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <Icon className="size-4 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="wrap-anywhere font-medium">{target.name}</span>
                        <span className="text-xs text-muted-foreground">{target.kind}</span>
                      </div>
                      {selected.mode === "App" && (
                        <code className="block wrap-anywhere text-xs text-muted-foreground">
                          {target.receiveId}
                        </code>
                      )}
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void run(() => testSend(selected, target))}
                    >
                      <Send /> Test
                    </Button>
                    {selected.mode === "App" && (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`Remove ${target.name}`}
                        title="Remove destination"
                        className="text-muted-foreground hover:text-destructive"
                        disabled={busy}
                        onClick={() => void run(() => removeTarget(selected, target))}
                      >
                        <Trash2 />
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {selected.mode === "App" && (
            <DestinationForm
              key={`${selected.id}-${targets.length}`}
              maxUserTargets={selected.maxUserTargets}
              userCount={targets.filter((target) => target.kind === "User").length}
              discovered={discovered}
              busy={busy}
              onSave={(values) => void run(() => saveTarget(selected, values))}
            />
          )}
        </section>
      )}
    </main>
  );
}

export function ApplicationForm({
  app,
  apps,
  busy,
  onSelect,
  onSave,
  onVerify,
  onDelete,
}: {
  app: FeishuApp | null;
  apps: FeishuApp[];
  busy: boolean;
  onSelect: (app: FeishuApp | null) => void;
  onSave: (values: FormData) => void;
  onVerify?: () => void;
  onDelete?: () => void;
}) {
  const [mode, setMode] = useState<FeishuAppMode>(app?.mode ?? "App");
  const firstApp = apps[0];
  return (
    <form className="grid gap-4">
      <div className="section-heading">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="application-heading" className="font-semibold">
            {app ? "Application" : "New application"}
          </h2>
          {apps.length > 1 && app && (
            <Select
              value={app.id}
              disabled={busy}
              onValueChange={(id) => {
                const selected = apps.find((item) => item.id === id);
                if (selected) onSelect(selected);
              }}
            >
              <SelectTrigger aria-label="Application" size="sm" className="max-w-52">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {apps.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {app && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span
                className="size-1.5 rounded-full bg-muted-foreground data-[state=Connected]:bg-emerald-600 data-[state=Failed]:bg-destructive"
                data-state={app.connectionStatus}
              />
              {app.connectionStatus}
            </span>
          )}
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <Button
            type="submit"
            size="sm"
            disabled={busy}
            onClick={(event) => submitForm(event, onSave)}
          >
            {app ? "Save changes" : "Create application"}
          </Button>
          {app?.mode === "App" && mode === "App" && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onVerify}>
              Verify credentials
            </Button>
          )}
          {app ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                disabled={busy}
                onClick={onDelete}
              >
                <Trash2 /> Delete application
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onSelect(null)}
              >
                <Plus /> Add application
              </Button>
            </>
          ) : (
            firstApp && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onSelect(firstApp)}
              >
                Cancel
              </Button>
            )
          )}
        </div>
      </div>
      {app?.lastError && <p className="text-xs text-destructive">{app.lastError}</p>}
      <fieldset className="grid min-w-0 gap-3" disabled={busy}>
        <div className="grid gap-3 sm:grid-cols-2">
          {mode === "App" ? (
            <div className="field">
              <Label htmlFor="appId">App ID</Label>
              <Input
                id="appId"
                name="appId"
                required
                maxLength={100}
                placeholder="cli_…"
                defaultValue={app?.appId ?? ""}
              />
            </div>
          ) : (
            <div className="field">
              <Label htmlFor="webhookUrl">Webhook URL</Label>
              <Input
                id="webhookUrl"
                name="webhookUrl"
                type="url"
                required={!app?.hasWebhookUrl}
                placeholder={
                  app?.hasWebhookUrl
                    ? "Saved · leave blank to keep"
                    : `${OPEN_DOMAINS.feishu}/open-apis/bot/v2/hook/…`
                }
              />
            </div>
          )}
          <div className="field">
            <Label htmlFor="secret">{mode === "App" ? "App Secret" : "Signing secret"}</Label>
            <Input
              key={mode}
              id="secret"
              name={mode === "App" ? "appSecret" : "webhookSecret"}
              type="password"
              autoComplete="new-password"
              maxLength={1000}
              required={mode === "App" && !app?.hasAppSecret}
              placeholder={
                (mode === "App" ? app?.hasAppSecret : app?.hasWebhookSecret)
                  ? "Saved · leave blank to keep"
                  : mode === "App"
                    ? "Enter App Secret"
                    : "Optional"
              }
            />
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="field">
            <Label htmlFor="name">Application name</Label>
            <Input
              id="name"
              name="name"
              required
              maxLength={200}
              defaultValue={app?.name ?? "Feishu"}
            />
          </div>
          <div className={mode === "App" ? "grid gap-3 min-[420px]:grid-cols-2" : "grid"}>
            <div className="field">
              <Label htmlFor="mode">Connection mode</Label>
              <Select
                name="mode"
                value={mode}
                disabled={busy}
                onValueChange={(value) => setMode(value as FeishuAppMode)}
              >
                <SelectTrigger id="mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="App">Custom app</SelectItem>
                  <SelectItem value="Webhook">Group bot Webhook</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {mode === "App" && (
              <div className="field">
                <Label htmlFor="openDomain">Platform</Label>
                <Select
                  name="openDomain"
                  disabled={busy}
                  defaultValue={app?.openDomain ?? OPEN_DOMAINS.feishu}
                >
                  <SelectTrigger id="openDomain">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={OPEN_DOMAINS.feishu}>Feishu</SelectItem>
                    <SelectItem value={OPEN_DOMAINS.lark}>Lark</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        </div>
      </fieldset>
    </form>
  );
}

export function DestinationForm({
  userCount,
  maxUserTargets,
  discovered,
  busy,
  onSave,
}: {
  userCount: number;
  maxUserTargets: number;
  discovered: Chat[];
  busy: boolean;
  onSave: (values: FormData) => void;
}) {
  const userLimitReached = userCount >= maxUserTargets;
  const [kind, setKind] = useState<TargetKind>(userLimitReached ? "Chat" : "User");
  const [chat, setChat] = useState<Chat>({ name: "", receiveId: "" });
  return (
    <form>
      <fieldset className="grid min-w-0 gap-2" disabled={busy}>
        {discovered.length > 0 && (
          <Select
            value=""
            disabled={busy}
            onValueChange={(value) => {
              const match = discovered.find((item) => item.receiveId === value);
              if (match) {
                setKind("Chat");
                setChat(match);
              }
            }}
          >
            <SelectTrigger aria-label="Discovered chats" className="w-full">
              <SelectValue placeholder="Select a discovered chat" />
            </SelectTrigger>
            <SelectContent>
              {discovered.map((item) => (
                <SelectItem key={item.receiveId} value={item.receiveId}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <div className="grid items-end gap-2 min-[460px]:grid-cols-[7rem_minmax(0,1fr)] md:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1.6fr)_auto]">
          <div className="field">
            <Label htmlFor="kind">Kind</Label>
            <Select
              name="kind"
              value={kind}
              disabled={busy}
              onValueChange={(value) => {
                setKind(value as TargetKind);
                setChat({ name: "", receiveId: "" });
              }}
            >
              <SelectTrigger id="kind">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="User" disabled={userLimitReached}>
                  User
                </SelectItem>
                <SelectItem value="Chat">Chat</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="field">
            <Label htmlFor="targetName">Name</Label>
            <Input
              id="targetName"
              name="name"
              placeholder={kind === "User" ? "User name" : "Chat name"}
              required
              maxLength={200}
              value={chat.name}
              onChange={(event) => setChat({ ...chat, name: event.target.value })}
            />
          </div>
          <div className="field min-[460px]:max-md:col-span-2">
            <Label htmlFor="receiveId">{kind === "User" ? "Open ID" : "Chat ID"}</Label>
            <Input
              id="receiveId"
              name="receiveId"
              className="font-mono"
              placeholder={kind === "User" ? "ou_…" : "oc_…"}
              required
              maxLength={200}
              value={chat.receiveId}
              onChange={(event) => setChat({ ...chat, receiveId: event.target.value })}
            />
          </div>
          <Button
            type="submit"
            variant="outline"
            className="min-[460px]:max-md:col-span-2"
            onClick={(event) => submitForm(event, onSave)}
          >
            <Plus /> Add destination
          </Button>
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          {userCount} / {maxUserTargets} users configured. Enable private questions in Tools →
          ask_user_question.
        </p>
      </fieldset>
    </form>
  );
}

// 沙箱会在 submit 事件前阻止提交，激活提交按钮时主动校验表单。
// The sandbox blocks submission before the submit event, so validate when the submit button is activated.
function submitForm(event: MouseEvent<HTMLButtonElement>, save: (values: FormData) => void) {
  event.preventDefault();
  const form = event.currentTarget.form;
  if (form?.reportValidity()) save(new FormData(form));
}

async function request<T>(
  api: ExtensionApi,
  path: string,
  options?: {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    query?: Record<string, string | number | boolean>;
    body?: unknown;
  },
): Promise<T> {
  let value: unknown = await api.server.request<unknown>(path, options);
  while (isEnvelope(value)) {
    if (value.code !== 0) throw new Error(value.title ?? "The Feishu request failed.");
    value = value.data;
  }
  return value as T;
}

function isEnvelope(value: unknown): value is ApiEnvelope<unknown> {
  return (
    typeof value === "object" && value !== null && "code" in value && typeof value.code === "number"
  );
}
