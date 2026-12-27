import * as React from "react";
import { Button } from "@agw/extension-sdk/ui";
import { Bot, GitPullRequest, Plus, TriangleAlert } from "lucide-react";

import { cx, EmptyState, HowItWorks, StatusDot } from "./components";
import { RULE_KIND, ruleState } from "./labels";
import { RuleEditor } from "./rule-editor";
import type { TaskPilotViewContext } from "./taskpilot-app";
import type { TaskPilotRuleOptions } from "./types";

type Selection = { kind: "rule"; id: string } | { kind: "new"; request: number } | null;

export function RulesView({
  view,
  newRuleRequest,
}: {
  view: TaskPilotViewContext;
  newRuleRequest: number;
}) {
  const { api, revision, showError } = view;
  const [options, setOptions] = React.useState<TaskPilotRuleOptions | null>(null);
  React.useEffect(() => {
    let mounted = true;
    void api
      .getRuleOptions()
      .then((next) => {
        if (mounted) setOptions(next);
      })
      .catch(showError);
    return () => {
      mounted = false;
    };
  }, [api, revision, showError]);

  const [selection, setSelection] = React.useState<Selection>(() =>
    newRuleRequest > 0 ? { kind: "new", request: newRuleRequest } : null,
  );
  React.useEffect(() => {
    if (newRuleRequest > 0) setSelection({ kind: "new", request: newRuleRequest });
  }, [newRuleRequest]);

  // 已删除的规则放在最后。Deleted rules go last.
  const rules = [...view.rules].sort(
    (left, right) => Number(Boolean(left.deletedAt)) - Number(Boolean(right.deletedAt)),
  );
  const selectedRule =
    selection?.kind === "rule" ? rules.find((rule) => rule.id === selection.id) : undefined;
  const effective: Selection =
    selection?.kind === "new"
      ? selection
      : selectedRule
        ? selection
        : rules[0] && !rules[0].deletedAt
          ? { kind: "rule", id: rules[0].id }
          : null;
  const startNewRule = () => setSelection({ kind: "new", request: Date.now() });

  return (
    <div className="grid h-full min-h-0 grid-rows-[minmax(0,35%)_minmax(0,1fr)] md:grid-cols-[18rem_minmax(0,1fr)] md:grid-rows-1">
      <aside
        aria-label="Rules"
        className="flex min-h-0 flex-col border-b border-border md:border-r md:border-b-0"
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">
            Each rule turns matching events into matters.
          </p>
          <Button size="sm" className="h-7 text-xs" onClick={startNewRule}>
            <Plus />
            New rule
          </Button>
        </div>
        <ul className="grid min-h-0 flex-1 content-start gap-0.5 overflow-auto px-2 py-2">
          {rules.length === 0 ? (
            <li className="px-1 py-2 text-xs text-muted-foreground">No rules yet.</li>
          ) : (
            rules.map((rule) => {
              const state = ruleState(rule);
              const isSelected = effective?.kind === "rule" && effective.id === rule.id;
              const KindIcon = rule.kind === RULE_KIND.delivery ? GitPullRequest : Bot;
              return (
                <li key={rule.id}>
                  <Button
                    variant="ghost"
                    aria-current={isSelected ? "true" : undefined}
                    className={cx(
                      "h-auto w-full items-start justify-start gap-2.5 px-2 py-1.5 text-left font-normal",
                      isSelected && "bg-accent text-accent-foreground",
                      rule.deletedAt && "opacity-60",
                    )}
                    onClick={() => setSelection({ kind: "rule", id: rule.id })}
                  >
                    <KindIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="truncate text-sm font-medium">{rule.name}</span>
                      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <StatusDot tone={state.tone} />
                        <span className="truncate">
                          {rule.kind === RULE_KIND.delivery ? "PR delivery" : "Agent follow-up"} ·{" "}
                          {state.label}
                        </span>
                      </span>
                    </span>
                    {rule.subscriptionError && !rule.deletedAt ? (
                      <TriangleAlert
                        aria-label="Event subscription failed"
                        className="mt-0.5 size-4 shrink-0 text-destructive"
                      />
                    ) : null}
                  </Button>
                </li>
              );
            })
          )}
        </ul>
      </aside>
      <section aria-label="Rule details" className="flex min-h-0 min-w-0 flex-col">
        {effective?.kind === "new" ? (
          <RuleEditor
            key={`new-${effective.request}`}
            view={view}
            options={options}
            ruleId={null}
            onSaved={(id) => setSelection({ kind: "rule", id })}
            onCancel={() => setSelection(null)}
          />
        ) : effective?.kind === "rule" ? (
          <RuleEditor
            key={effective.id}
            view={view}
            options={options}
            ruleId={effective.id}
            onSaved={(id) => setSelection({ kind: "rule", id })}
            onCancel={() => setSelection(null)}
          />
        ) : rules.length === 0 ? (
          <div className="overflow-auto px-4 py-4">
            <HowItWorks
              action={
                <Button size="sm" onClick={startNewRule}>
                  <Plus />
                  Create a rule
                </Button>
              }
            />
          </div>
        ) : (
          <EmptyState title="Choose a rule">
            <p>Select a rule on the left to see and change its settings, or create a new one.</p>
          </EmptyState>
        )}
      </section>
    </div>
  );
}
