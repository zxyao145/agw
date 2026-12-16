import * as React from "react";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@agw/extension-sdk/ui";
import { Plus } from "lucide-react";

import { cx, EmptyState, HowItWorks, StatusDot } from "./components";
import { MatterDetail } from "./matter-detail";
import { groupMatters, matterStatus } from "./matter-status";
import type { TaskPilotViewContext } from "./taskpilot-app";

const ALL_RULES = "all";

export function MattersView({
  view,
  onCreateRule,
}: {
  view: TaskPilotViewContext;
  onCreateRule: () => void;
}) {
  const [ruleFilter, setRuleFilter] = React.useState(ALL_RULES);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const ruleNames = React.useMemo(
    () => new Map(view.rules.map((rule) => [rule.id, rule.name])),
    [view.rules],
  );
  const filtered = React.useMemo(
    () =>
      ruleFilter === ALL_RULES
        ? view.matters
        : view.matters.filter((matter) => matter.ruleId === ruleFilter),
    [ruleFilter, view.matters],
  );
  const groups = React.useMemo(() => groupMatters(filtered), [filtered]);
  const ordered = groups.flatMap((group) => group.matters);
  const selected = ordered.find((matter) => matter.id === selectedId) ?? ordered[0] ?? null;
  const activeRules = view.rules.filter((rule) => !rule.deletedAt);

  // 状态变化可能改变分组顺序。Keep the selection when status changes reorder groups.
  const currentId = selected?.id ?? null;
  React.useEffect(() => setSelectedId(currentId), [currentId]);

  if (activeRules.length === 0 && view.matters.length === 0)
    return (
      <div className="h-full overflow-auto px-4 py-4">
        <HowItWorks
          action={
            <Button size="sm" onClick={onCreateRule}>
              <Plus />
              Create a rule
            </Button>
          }
        />
      </div>
    );

  return (
    <div className="grid h-full min-h-0 grid-rows-[minmax(0,40%)_minmax(0,1fr)] md:grid-cols-[18rem_minmax(0,1fr)] md:grid-rows-1">
      <aside
        aria-label="Matters"
        className="flex min-h-0 flex-col border-b border-border md:border-r md:border-b-0"
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Select value={ruleFilter} onValueChange={setRuleFilter}>
            <SelectTrigger size="sm" aria-label="Filter by rule" className="h-7 w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_RULES}>All rules</SelectItem>
              {view.rules.map((rule) => (
                <SelectItem key={rule.id} value={rule.id}>
                  {rule.name}
                  {rule.deletedAt ? " (deleted)" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-2 py-2">
          {groups.length === 0 ? (
            <p className="px-1 py-2 text-xs text-muted-foreground">No matters for this rule yet.</p>
          ) : (
            groups.map((group) => (
              <section key={group.id} aria-label={group.label} className="pb-2">
                <h2 className="flex items-center justify-between px-2 pt-1 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  {group.label}
                  <span className="tabular-nums">{group.matters.length}</span>
                </h2>
                <ul className="grid gap-0.5">
                  {group.matters.map((matter) => {
                    const status = matterStatus(matter);
                    const isSelected = matter.id === selected?.id;
                    return (
                      <li key={matter.id}>
                        <Button
                          variant="ghost"
                          aria-current={isSelected ? "true" : undefined}
                          className={cx(
                            "h-auto w-full items-start justify-start gap-2.5 px-2 py-1.5 text-left font-normal",
                            isSelected && "bg-accent text-accent-foreground",
                          )}
                          onClick={() => setSelectedId(matter.id)}
                        >
                          <StatusDot tone={status.tone} className="mt-1.5" />
                          <span className="grid min-w-0 flex-1 gap-0.5">
                            <span className="truncate text-sm font-medium">
                              {matter.title || matter.matterKey}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">
                              {status.label} · {ruleNames.get(matter.ruleId) ?? "Unknown rule"}
                            </span>
                          </span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
        </div>
      </aside>
      <section aria-label="Matter details" className="flex min-h-0 min-w-0 flex-col">
        {selected ? (
          <MatterDetail
            key={selected.id}
            view={view}
            matter={selected}
            rule={view.rules.find((rule) => rule.id === selected.ruleId) ?? null}
          />
        ) : (
          <EmptyState title="No matters yet">
            <p>
              A matter appears when one of your rules accepts an event. If nothing shows up, check
              in the Events view that the rule&apos;s event source is receiving events.
            </p>
          </EmptyState>
        )}
      </section>
    </div>
  );
}
