"use client";

import { useState } from "react";
import {
  ArrowLeft,
  Bell,
  BookOpenText,
  Bot,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  Info,
  Layers,
  ListChecks,
  LockKeyhole,
  MessageCircleQuestion,
  MessagesSquare,
  Puzzle,
  Radio,
  Search,
  Send,
  Shield,
  SlidersHorizontal,
  SquareTerminal,
  UserRound,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { apiGet, apiPut, getApiErrorMessage, type components } from "@agw/api";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  cn,
} from "@agw/components";
import { useMutation, useQuery } from "@agw/components/query";
import { ToolSchema } from "./tool-schema";

const channelPath = "/api/tools/question-channels";
type Tool = components["schemas"]["ToolCatalogEntry"];
type Settings = components["schemas"]["QuestionChannelSettings"];

const categoryIcons: Record<string, LucideIcon> = {
  "Background Agents": Bot,
  Events: Radio,
  File: FileDiff,
  "File Access": FolderOpen,
  Git: GitBranch,
  Interaction: MessageCircleQuestion,
  Mode: SlidersHorizontal,
  Notifications: Bell,
  "Project Memory": BookOpenText,
  Shell: SquareTerminal,
  Todo: ListChecks,
  "User Memory": UserRound,
  Web: Globe,
};

function toolName(tool: Tool) {
  return tool.name.startsWith("extension:") ? tool.displayName : tool.name;
}

function ToolIcon({ tool, large = false }: { tool: Tool; large?: boolean }) {
  const Icon = tool.name.startsWith("extension:")
    ? Puzzle
    : (categoryIcons[tool.category] ?? Wrench);
  return (
    <span
      className={cn(
        "grid shrink-0 place-items-center bg-muted/60 text-foreground/80",
        large ? "size-10 rounded-xl" : "hidden size-8 rounded-lg @4xl:grid",
      )}
    >
      <Icon className={large ? "size-5" : "size-4"} aria-hidden="true" />
    </span>
  );
}

const permissionLabels = {
  none: "None",
  readOnly: "Read only",
  write: "Write",
  execute: "Execute",
};

const permissionDescriptions = {
  none: "This tool needs no special permission to run. It can still ask you for input.",
  readOnly: "This tool only needs permission to read data.",
  write: "This tool needs permission to create, change, or delete data.",
  execute: "This tool needs permission to run commands.",
};

function permissionLabel(tool: Tool) {
  return tool.requiredPermission ? permissionLabels[tool.requiredPermission] : "—";
}

function planModeLabel(tool: Tool) {
  return tool.allowInPlanMode ? "Allowed" : "Unavailable";
}

function workspaceLabel(tool: Tool) {
  return tool.requiresWorkspace ? "Required" : "Optional";
}

function ToolListRow({ tool, onOpen }: { tool: Tool; onOpen: (name: string) => void }) {
  return (
    <TableRow
      className="group cursor-pointer focus-within:bg-muted/50"
      onClick={() => onOpen(tool.name)}
    >
      <TableCell className="px-3 py-1.5 text-sm">
        <div className="flex min-w-0 items-center gap-3">
          <ToolIcon tool={tool} />
          <div className="min-w-0">
            <Button
              variant="link"
              size="sm"
              className="block h-auto max-w-full whitespace-normal px-0 py-0 text-left font-mono text-[13px] leading-5 text-foreground [overflow-wrap:anywhere] hover:no-underline"
            >
              {toolName(tool)}
            </Button>
            <p className="truncate text-xs leading-5 text-muted-foreground">{tool.description}</p>
            <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere] @2xl:hidden">
              {[tool.category, tool.source, ...tool.toolBlocks].join(" · ")}
              <span className="block @lg:hidden">Permission · {permissionLabel(tool)}</span>
            </p>
          </div>
        </div>
      </TableCell>
      <TableCell className="hidden px-3 py-1.5 text-sm [overflow-wrap:anywhere] @2xl:table-cell">
        {tool.category}
        {tool.toolBlocks.length > 0 && (
          <div className="mt-0.5 text-xs text-muted-foreground">
            <span className="sr-only">ToolBlock </span>
            {tool.toolBlocks.join(", ")}
          </div>
        )}
      </TableCell>
      <TableCell className="hidden px-3 py-1.5 text-sm text-muted-foreground [overflow-wrap:anywhere] @2xl:table-cell">
        {tool.source}
      </TableCell>
      <TableCell className="hidden px-3 py-1.5 text-sm @lg:table-cell">
        <span
          className={cn(
            "whitespace-nowrap text-xs",
            tool.requiredPermission && tool.requiredPermission !== "none"
              ? "rounded-md bg-muted px-2 py-1 font-medium"
              : "px-2 text-muted-foreground",
          )}
        >
          {permissionLabel(tool)}
        </span>
      </TableCell>
      <TableCell className="px-3 py-1.5 text-sm">
        <span className={cn("text-xs", !tool.allowInPlanMode && "text-muted-foreground")}>
          {planModeLabel(tool)}
        </span>
      </TableCell>
      <TableCell className="px-3 py-1.5 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className={cn("text-xs", !tool.requiresWorkspace && "text-muted-foreground")}>
            {workspaceLabel(tool)}
          </span>
          <ChevronRight
            className="hidden size-4 shrink-0 text-muted-foreground/60 group-hover:text-foreground motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5 @4xl:block"
            aria-hidden="true"
          />
        </div>
      </TableCell>
    </TableRow>
  );
}

export function ToolsPage({
  initialSearch = "",
  initialCategory = "",
  onOpen,
}: {
  initialSearch?: string;
  initialCategory?: string;
  onOpen: (name: string, filters: { search: string; category: string }) => void;
}) {
  const [search, setSearch] = useState(initialSearch);
  const [category, setCategory] = useState(initialCategory);
  const catalog = useQuery({
    queryKey: ["tools", "catalog"],
    queryFn: async () => (await apiGet("/api/tools/catalog")) as Tool[],
  });
  const tools = catalog.data ?? [];
  const categories = Array.from(new Set(tools.map((tool) => tool.category))).sort();
  const words = search.toLowerCase().trim().split(/\s+/);
  const visible = tools
    .filter((tool) => {
      if (category && tool.category !== category) return false;
      const text = [
        toolName(tool),
        tool.displayName,
        tool.category,
        tool.source,
        ...tool.toolBlocks,
        tool.description,
      ]
        .join(" ")
        .toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => toolName(a).localeCompare(toolName(b)));
  return (
    <div className="@container w-full text-sm">
      <header className="sticky -top-4 z-10 flex flex-wrap items-center justify-between gap-3 bg-background py-3">
        <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
          Tools
          {catalog.data && (
            <span
              className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground"
              aria-live="polite"
            >
              {visible.length === tools.length
                ? tools.length
                : `${visible.length} / ${tools.length}`}
            </span>
          )}
        </h1>
        <div className="flex w-full items-center gap-2 @2xl:w-auto">
          <div className="relative min-w-0 flex-1 @2xl:w-64 @2xl:flex-none">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              aria-label="Search tools"
              placeholder="Search tools…"
              className="h-8 pl-8 pr-8 text-sm shadow-none"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearch("");
              }}
            />
            {search && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="absolute right-0.5 top-0.5 size-7 text-muted-foreground"
                aria-label="Clear search"
                onClick={() => setSearch("")}
              >
                <X />
              </Button>
            )}
          </div>
          <Select
            value={category || "*"}
            onValueChange={(value) => setCategory(value === "*" ? "" : value)}
          >
            <SelectTrigger
              size="sm"
              aria-label="Filter by category"
              className="max-w-[48%] gap-2 text-xs shadow-none @2xl:max-w-48"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="*">All categories</SelectItem>
              {categories.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </header>
      {catalog.isPending ? (
        <div role="status" aria-label="Loading tools" className="space-y-2">
          {[1, 2, 3, 4].map((index) => (
            <Skeleton key={index} className="h-14" />
          ))}
        </div>
      ) : catalog.isError ? (
        <p role="alert" className="text-destructive">
          {getApiErrorMessage(catalog.error)}
        </p>
      ) : !visible.length ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-4 text-muted-foreground">
          <p role="status">
            {tools.length ? "No tools match your filters." : "No tools available."}
          </p>
          {tools.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setCategory("");
                setSearch("");
              }}
            >
              Clear filters
            </Button>
          )}
        </div>
      ) : (
        <div className="overflow-hidden rounded-md border border-border bg-card">
          <Table aria-label="Tools" className="table-fixed tabular-nums">
            <TableHeader className="bg-muted/30">
              <TableRow className="hover:bg-transparent">
                <TableHead className="h-8 px-3 text-xs">Tool</TableHead>
                <TableHead className="hidden h-8 w-[18%] px-3 text-xs @2xl:table-cell">
                  Category
                </TableHead>
                <TableHead className="hidden h-8 w-[10%] px-3 text-xs @2xl:table-cell">
                  Source
                </TableHead>
                <TableHead className="hidden h-8 w-26 px-3 text-xs @lg:table-cell @4xl:w-[12%]">
                  <span className="pl-2">Permission</span>
                </TableHead>
                <TableHead className="h-8 w-26 px-3 text-xs @4xl:w-[12%]">Plan Mode</TableHead>
                <TableHead className="h-8 w-24 px-3 text-xs @4xl:w-[13%]">Workspace</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((tool) => (
                <ToolListRow
                  key={tool.name}
                  tool={tool}
                  onOpen={(name) => onOpen(name, { search, category })}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function channelKey({
  extensionId,
  channelId,
  targetId,
}: components["schemas"]["QuestionChannelAddress"]) {
  return JSON.stringify([extensionId, channelId, targetId]);
}

type FeishuSetup = { active: boolean; open: () => void };

function ApprovalChannels({ feishuSetup }: { feishuSetup?: FeishuSetup }) {
  const settings = useQuery({
    queryKey: ["tools", "question-channels"],
    queryFn: async () => (await apiGet(channelPath)) as Settings,
    staleTime: 0,
  });
  const save = useMutation({
    mutationFn: async (body: components["schemas"]["QuestionChannelUpdateRequest"]) =>
      apiPut(channelPath, { body }),
    onError: (error) => toast.error(getApiErrorMessage(error)),
    onSettled: async () => {
      await settings.refetch();
    },
  });
  const channels = settings.data?.channels ?? [];
  const hasFeishuTarget = channels.some(
    (channel) => channel.available && channel.address.channelId === "feishu",
  );
  const pending = save.isPending ? new Set(save.variables.enabledChannels.map(channelKey)) : null;
  return (
    <section aria-labelledby="channels-heading" className="space-y-2">
      <h2 id="channels-heading" className="text-sm font-semibold">
        Approval Channels
      </h2>
      <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center gap-3 px-3 py-2.5">
          <MessagesSquare className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
            <span className="font-medium">System</span>
            <span className="text-xs text-muted-foreground">In chat</span>
          </span>
          <span className="text-xs text-muted-foreground">Always on</span>
          <Switch aria-label="System" checked disabled />
        </div>
        {settings.isPending && (
          <p className="px-3 py-2 text-xs text-muted-foreground">Loading channels…</p>
        )}
        {settings.isError && (
          <p role="alert" className="px-3 py-2 text-destructive">
            {getApiErrorMessage(settings.error)}
          </p>
        )}
        {settings.isSuccess && !hasFeishuTarget && (
          <div className="flex items-start gap-3 px-3 py-2.5">
            <Send className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">Feishu</p>
              <p className="text-xs leading-5 text-muted-foreground">
                {feishuSetup?.active
                  ? "Add a User destination in Feishu settings to receive questions in a private chat."
                  : "Enable Feishu on the server and in Desktop, then add a User destination."}
              </p>
            </div>
            {feishuSetup && (
              <Button variant="outline" size="sm" onClick={feishuSetup.open}>
                {feishuSetup.active ? "Feishu settings" : "Open Extensions"}
              </Button>
            )}
          </div>
        )}
        {channels.map((channel) => {
          const key = channelKey(channel.address);
          const Icon = channel.address.channelId === "feishu" ? Send : Puzzle;
          return (
            <div key={key} className="flex items-center gap-3 px-3 py-2.5">
              <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">
                {channel.name}
              </span>
              {!channel.available && (
                <span className="text-xs text-muted-foreground">Unavailable</span>
              )}
              <Switch
                aria-label={channel.name}
                checked={pending ? pending.has(key) : channel.enabled}
                disabled={save.isPending || (!channel.available && !channel.enabled)}
                onCheckedChange={(checked) =>
                  save.mutate({
                    version: settings.data?.version ?? null,
                    enabledChannels: channels
                      .filter((item) => (item === channel ? checked : item.enabled))
                      .map((item) => item.address),
                  })
                }
              />
            </div>
          );
        })}
      </div>
      <p className="flex items-start gap-1.5 text-xs leading-5 text-muted-foreground">
        <LockKeyhole className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        Each enabled channel receives all questions, including those marked as secret. The first
        valid answer continues the conversation.
      </p>
    </section>
  );
}

function ToolDescription({ description }: { description: string }) {
  const [expanded, setExpanded] = useState(false);
  const firstParagraph = description.split(/\r?\n\s*\r?\n/, 1)[0] ?? "";
  const canExpand = firstParagraph.length < description.length || description.length > 180;
  return (
    <section aria-labelledby="tool-description-heading">
      <h2 id="tool-description-heading" className="mb-2 text-sm font-semibold">
        Description
      </h2>
      <p
        id="tool-description"
        className={cn(
          "leading-relaxed text-muted-foreground [overflow-wrap:anywhere]",
          expanded ? "whitespace-pre-line" : canExpand && "line-clamp-2",
        )}
      >
        {expanded ? description : firstParagraph}
      </p>
      {canExpand && (
        <Button
          variant="link"
          size="sm"
          aria-expanded={expanded}
          aria-controls="tool-description"
          className="mt-1 h-auto gap-1 px-0 py-0 text-xs text-foreground has-[>svg]:px-0"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Full description"}
          <ChevronDown
            className={cn("size-3.5 motion-safe:transition-transform", expanded && "rotate-180")}
          />
        </Button>
      )}
    </section>
  );
}

export function ToolDetailPage({
  name,
  onBack,
  feishuSetup,
}: {
  name: string;
  onBack: () => void;
  feishuSetup?: FeishuSetup;
}) {
  const detail = useQuery({
    queryKey: ["tools", "detail", name],
    queryFn: async () =>
      (await apiGet("/api/tools/detail", { params: { query: { name } } })) as Tool,
    enabled: !!name,
    staleTime: 0,
  });
  const tool = detail.data;
  return (
    <div className="@container w-full max-w-4xl space-y-4 text-sm">
      <Button
        variant="ghost"
        size="sm"
        onClick={onBack}
        className="-ml-2.5 gap-1.5 text-muted-foreground"
      >
        <ArrowLeft className="size-4" /> Tools
      </Button>
      {!name ? (
        <p>Tool name is required.</p>
      ) : detail.isPending ? (
        <div role="status" aria-label="Loading tool" className="space-y-3">
          <Skeleton className="h-9 w-56" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : detail.isError ? (
        <p role="alert" className="text-destructive">
          {getApiErrorMessage(detail.error)}
        </p>
      ) : (
        tool && (
          <>
            <header aria-label="Basic Information" className="flex items-center gap-3">
              <ToolIcon tool={tool} large />
              <div className="min-w-0 space-y-1">
                <h1 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
                  {tool.displayName}
                </h1>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  <span>{tool.source}</span>
                  <span aria-hidden="true">/</span>
                  <span>{tool.category}</span>
                  {tool.toolBlocks.length > 0 && (
                    <span className="inline-flex items-center gap-1.5">
                      <Layers className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>ToolBlock · {tool.toolBlocks.join(", ")}</span>
                    </span>
                  )}
                  {tool.name !== tool.displayName && <code>{tool.name}</code>}
                </div>
              </div>
            </header>
            <ToolDescription key={tool.name} description={tool.description} />
            {tool.name === "ask_user_question" && <ApprovalChannels feishuSetup={feishuSetup} />}
            <dl
              aria-label="Permissions"
              className="grid gap-2 border-y border-border py-3 @lg:grid-cols-3 @lg:gap-0 @lg:divide-x @lg:divide-border"
            >
              <Permission
                icon={Shield}
                label="Required permission"
                value={permissionLabel(tool)}
                description={
                  tool.requiredPermission
                    ? permissionDescriptions[tool.requiredPermission]
                    : "This tool has not declared what access it needs."
                }
              />
              <Permission
                icon={ClipboardList}
                label="Plan Mode"
                value={planModeLabel(tool)}
                description={
                  tool.allowInPlanMode
                    ? "The agent can use this tool while preparing a plan."
                    : "The agent must leave Plan Mode before it can use this tool."
                }
              />
              <Permission
                icon={Folder}
                label="Workspace"
                value={workspaceLabel(tool)}
                description={
                  tool.requiresWorkspace
                    ? "This tool needs a project workspace to run."
                    : "This tool can run without a project workspace."
                }
              />
            </dl>
            <ToolSchema
              key={tool.name}
              inputSchema={tool.inputSchema}
              outputSchema={tool.outputSchema}
              extension={tool.name.startsWith("extension:")}
            />
          </>
        )
      )}
    </div>
  );
}

function Permission({
  icon: Icon,
  label,
  value,
  description,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  description: string;
}) {
  return (
    <div className="flex items-center justify-between gap-1 @lg:flex-col @lg:items-start @lg:px-3 @lg:first:pl-0 @lg:last:pr-0">
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground @lg:w-full">
        <Icon className="size-3.5 shrink-0" aria-hidden="true" />
        {label}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`About ${label}`}
              className="ml-auto size-5 cursor-help rounded-sm hover:text-foreground"
            >
              <Info className="size-3.5" aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            sideOffset={5}
            collisionPadding={8}
            className="max-w-64 leading-5"
          >
            {description}
          </TooltipContent>
        </Tooltip>
      </dt>
      <dd className="font-medium @lg:pl-5">{value}</dd>
    </div>
  );
}
