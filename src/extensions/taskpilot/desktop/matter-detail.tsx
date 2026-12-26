import * as React from "react";
import {
  Badge,
  Button,
  RadioGroup,
  RadioGroupItem,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@agw/extension-sdk/ui";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  ExternalLink,
  GitPullRequest,
  Info,
  LoaderCircle,
  MessageCircleQuestion,
  Pause,
  Play,
  Square,
  Trash2,
  Wrench,
  Zap,
} from "lucide-react";

import { cx, formatDate, formatNumber, JsonDetails, StatusDot, StatusText } from "./components";
import {
  ATTEMPT_PURPOSE_LABELS,
  ATTEMPT_STATE_LABELS,
  CARD_KIND,
  CARD_STATE,
  CARD_STATE_LABELS,
  DELIVERY_MODE,
  DELIVERY_STAGES,
  deliveryProgress,
  enumLabel,
  MATTER_STATE,
  REVIEW_STATE,
  REVIEW_STATE_LABELS,
  ROUND_INPUT_KIND_LABELS,
  ROUND_OUTCOME_LABELS,
  ROUND_STATE,
  ROUND_STATE_LABELS,
  ROUND_TRIGGER_LABELS,
  RULE_KIND,
} from "./labels";
import { matterStatus, type StatusTone } from "./matter-status";
import type { TaskPilotViewContext } from "./taskpilot-app";
import type {
  TaskPilotCardSummary,
  TaskPilotDeliverySummary,
  TaskPilotMatterDetails,
  TaskPilotMatterSummary,
  TaskPilotReviewSummary,
  TaskPilotRoundDetails,
  TaskPilotRoundSummary,
  TaskPilotRuleSummary,
} from "./types";

type DetailTab = "questions" | "rounds" | "checks" | "delivery";

type MatterData = {
  details: TaskPilotMatterDetails;
  rounds: TaskPilotRoundSummary[];
  reviews: TaskPilotReviewSummary[];
  deliveries: TaskPilotDeliverySummary[];
};

const TAB_LIST_CLASS =
  "h-9 w-full shrink-0 justify-start gap-3 rounded-none border-b border-border bg-transparent p-0 px-4";
const TAB_TRIGGER_CLASS =
  "h-9 flex-none gap-1.5 rounded-none border-b-2 border-transparent px-0.5 text-xs data-[state=active]:border-foreground data-[state=active]:bg-transparent data-[state=active]:shadow-none";
const TAB_CONTENT_CLASS = "mt-0 min-h-0 flex-1 overflow-auto px-4 py-3";

export function MatterDetail({
  view,
  matter,
  rule,
}: {
  view: TaskPilotViewContext;
  matter: TaskPilotMatterSummary;
  rule: TaskPilotRuleSummary | null;
}) {
  const { api, revision, showError } = view;
  const [data, setData] = React.useState<MatterData | null>(null);
  const [tab, setTab] = React.useState<DetailTab | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    void Promise.all([
      api.getMatter(matter.id),
      api.listRounds(matter.id),
      api.listReviews(matter.id),
      api.getDeliveries(matter.id),
    ])
      .then(([details, rounds, reviews, deliveries]) => {
        if (!cancelled) setData({ details, rounds, reviews, deliveries });
      })
      .catch((value: unknown) => {
        if (!cancelled) showError(value);
      });
    return () => {
      cancelled = true;
    };
  }, [
    api,
    matter.id,
    matter.version,
    matter.activeRoundId,
    matter.queuedRounds,
    revision,
    showError,
  ]);

  const status = matterStatus(matter);
  const isDelivery = rule?.kind === RULE_KIND.delivery;
  const openQuestions =
    data?.details.cards.filter((card) => card.state === CARD_STATE.open).length ?? 0;
  const showDelivery = isDelivery || (data?.deliveries.length ?? 0) > 0;
  const activeTab: DetailTab =
    tab ?? (openQuestions > 0 ? "questions" : showDelivery ? "delivery" : "rounds");
  const canRun = matter.state === MATTER_STATE.active || matter.state === MATTER_STATE.waitingHuman;
  const request = { id: matter.id, version: matter.version };

  async function deleteMatter() {
    const confirmed = await view.confirm(
      `Delete “${matter.title || matter.matterKey}” and its TaskPilot history? This cancels its rounds and scheduled checks. The rule can create a new matter from future events. This cannot be undone.`,
      "Delete matter",
    );
    if (confirmed) await view.run("Matter deleted", () => api.deleteMatter(request));
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="grid shrink-0 gap-2.5 border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="grid min-w-0 flex-1 basis-60 gap-0.5">
            <h2 className="truncate text-base font-semibold">{matter.title || matter.matterKey}</h2>
            <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              {isDelivery ? (
                <GitPullRequest className="size-3.5 shrink-0" />
              ) : (
                <Bot className="size-3.5 shrink-0" />
              )}
              <span className="shrink-0">{rule?.name ?? "Unknown rule"}</span>
              <span aria-hidden="true">·</span>
              <code className="truncate font-mono" title={matter.matterKey}>
                {matter.matterKey}
              </code>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {matter.link ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => void view.extension.ui.openExternal(matter.link!).catch(showError)}
              >
                <ExternalLink />
                Open link
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              disabled={view.busy || !canRun}
              title={canRun ? undefined : "Resume the matter first."}
              onClick={() => void view.run("Round queued", () => api.runMatter(request))}
            >
              <Zap />
              Run now
            </Button>
            {canRun ? (
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                disabled={view.busy}
                onClick={() => void view.run("Matter paused", () => api.pauseMatter(request))}
              >
                <Pause />
                Pause
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                disabled={view.busy}
                onClick={() => void view.run("Matter resumed", () => api.resumeMatter(request))}
              >
                <Play />
                Resume
              </Button>
            )}
            {matter.activeRoundId ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs text-destructive hover:text-destructive"
                disabled={view.busy}
                onClick={() =>
                  void (async () => {
                    if (!(await view.confirm("Cancel the running round?", "Cancel round"))) return;
                    await view.run("Cancellation requested", () =>
                      api.cancelMatter({ ...request, roundId: matter.activeRoundId! }),
                    );
                  })()
                }
              >
                <Square />
                Cancel round
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-xs text-destructive hover:text-destructive"
              disabled={view.busy}
              onClick={() => void deleteMatter()}
            >
              <Trash2 />
              Delete
            </Button>
          </div>
        </div>
        <p className="flex items-start gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm">
          <StatusDot tone={status.tone} className="mt-1.5" />
          <span>
            <span className="font-medium">{status.label}.</span>{" "}
            <span className="text-muted-foreground">{status.description}</span>
          </span>
        </p>
      </header>

      {data === null ? (
        <p role="status" className="px-4 py-3 text-muted-foreground">
          Loading…
        </p>
      ) : (
        <Tabs
          value={activeTab}
          onValueChange={(value) => setTab(value as DetailTab)}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <TabsList className={TAB_LIST_CLASS}>
            {showDelivery ? (
              <TabsTrigger value="delivery" className={TAB_TRIGGER_CLASS}>
                PR delivery
                <Count value={data.deliveries.length} />
              </TabsTrigger>
            ) : null}
            <TabsTrigger value="questions" className={TAB_TRIGGER_CLASS}>
              Questions
              <Count value={openQuestions} highlight />
            </TabsTrigger>
            <TabsTrigger value="rounds" className={TAB_TRIGGER_CLASS}>
              Rounds
              <Count value={data.rounds.length} />
            </TabsTrigger>
            <TabsTrigger value="checks" className={TAB_TRIGGER_CLASS}>
              Scheduled checks
              <Count
                value={
                  data.reviews.filter((review) => review.state !== REVIEW_STATE.cancelled).length
                }
              />
            </TabsTrigger>
          </TabsList>
          {showDelivery ? (
            <TabsContent value="delivery" className={TAB_CONTENT_CLASS}>
              <DeliveryTab view={view} deliveries={data.deliveries} />
            </TabsContent>
          ) : null}
          <TabsContent value="questions" className={TAB_CONTENT_CLASS}>
            <QuestionsTab view={view} cards={data.details.cards} />
          </TabsContent>
          <TabsContent value="rounds" className={TAB_CONTENT_CLASS}>
            <RoundsTab view={view} rounds={data.rounds} />
          </TabsContent>
          <TabsContent value="checks" className={TAB_CONTENT_CLASS}>
            <ChecksTab view={view} reviews={data.reviews} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

function Count({ value, highlight = false }: { value: number; highlight?: boolean }) {
  if (value === 0) return null;
  return (
    <span
      className={cx(
        "rounded-full px-1.5 text-[11px] tabular-nums",
        highlight
          ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
          : "bg-muted text-muted-foreground",
      )}
    >
      {value}
    </span>
  );
}

/* ---------- Questions ---------- */

function answerSummary(card: TaskPilotCardSummary): string | null {
  const answer = card.answer;
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return null;
  const parts: string[] = [];
  if (typeof answer.option === "number") {
    parts.push(card.options[answer.option]?.label ?? `Option ${answer.option + 1}`);
  }
  if (typeof answer.text === "string" && answer.text.trim()) parts.push(answer.text.trim());
  return parts.length > 0 ? parts.join(" — ") : null;
}

function QuestionsTab({
  view,
  cards,
}: {
  view: TaskPilotViewContext;
  cards: TaskPilotCardSummary[];
}) {
  const [sentCardIds, setSentCardIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const open = cards.filter((card) => card.state === CARD_STATE.open);
  const earlier = cards.filter((card) => card.state !== CARD_STATE.open);

  if (cards.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        No questions. When the Agent needs a decision, its question appears here and your answer
        starts the next round.
      </p>
    );

  return (
    <div className="grid max-w-3xl gap-4">
      {open.length > 0 ? (
        <div className="grid gap-2">
          {open.map((card) => (
            <OpenCard
              key={card.id}
              view={view}
              card={card}
              sent={sentCardIds.has(card.id)}
              onSent={() => setSentCardIds((current) => new Set(current).add(card.id))}
            />
          ))}
        </div>
      ) : null}
      {earlier.length > 0 ? (
        <section className="grid gap-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">Earlier</h3>
          <ul className="divide-y divide-border border-y border-border">
            {earlier.map((card) => {
              const summary = answerSummary(card);
              return (
                <li key={card.id} className="grid gap-1 py-2">
                  <div className="flex items-center gap-2">
                    {card.kind === CARD_KIND.ask ? (
                      <MessageCircleQuestion className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <Info className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm">{card.title}</span>
                    <span className="text-xs text-muted-foreground">
                      {enumLabel(card.state, CARD_STATE_LABELS)}
                    </span>
                  </div>
                  {summary ? (
                    <p className="pl-5.5 text-xs text-muted-foreground">Answer: {summary}</p>
                  ) : null}
                  {card.resolvedReason ? (
                    <p className="pl-5.5 text-xs text-muted-foreground">{card.resolvedReason}</p>
                  ) : null}
                  {summary === null && card.answer !== null ? (
                    <div className="pl-5.5">
                      <JsonDetails label="Recorded answer" value={card.answer} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function OpenCard({
  view,
  card,
  sent,
  onSent,
}: {
  view: TaskPilotViewContext;
  card: TaskPilotCardSummary;
  sent: boolean;
  onSent: () => void;
}) {
  const [option, setOption] = React.useState("");
  const [text, setText] = React.useState("");
  const isQuestion = card.kind === CARD_KIND.ask;
  const canAnswer = isQuestion && card.notificationId !== null && !sent;
  const hasAnswer = option !== "" || (card.allowText && text.trim().length > 0);

  async function submit(): Promise<void> {
    const result = await view.run("Answer sent", () =>
      view.api.answerNotification({
        notificationId: card.notificationId!,
        option: option === "" ? null : Number(option),
        text: card.allowText ? text.trim() || null : null,
      }),
    );
    if (result) onSent();
  }

  return (
    <article className="grid gap-2.5 rounded-md border border-border px-3 py-2.5">
      <div className="flex items-start gap-2">
        {isQuestion ? (
          <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        ) : (
          <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
        <div className="grid min-w-0 flex-1 gap-1">
          <h3 className="text-sm font-medium">{card.title}</h3>
          {card.text ? <p className="text-sm whitespace-pre-wrap">{card.text}</p> : null}
          {card.about ? <p className="text-xs text-muted-foreground">About: {card.about}</p> : null}
        </div>
      </div>
      {isQuestion && card.options.length > 0 ? (
        <RadioGroup
          value={option}
          onValueChange={setOption}
          disabled={!canAnswer || view.busy}
          aria-label="Answer options"
          className="gap-1.5 pl-6"
        >
          {card.options.map((item, index) => {
            const id = `card-${card.id}-option-${index}`;
            return (
              <div key={id} className="flex items-center gap-2">
                <RadioGroupItem id={id} value={String(index)} />
                <label htmlFor={id} className="text-sm">
                  {item.label}
                </label>
                {card.recommend === index ? (
                  <Badge variant="outline" className="text-[11px] font-normal">
                    Recommended
                  </Badge>
                ) : null}
              </div>
            );
          })}
        </RadioGroup>
      ) : null}
      {isQuestion && card.allowText && canAnswer ? (
        <div className="pl-6">
          <Textarea
            aria-label="Your answer"
            placeholder={card.options.length > 0 ? "Add details (optional)" : "Your answer"}
            rows={3}
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="min-h-16 text-sm"
          />
        </div>
      ) : null}
      {isQuestion ? (
        <div className="flex flex-wrap items-center gap-2 pl-6">
          {canAnswer ? (
            <Button
              size="sm"
              className="h-7 text-xs"
              disabled={view.busy || !hasAnswer}
              onClick={() => void submit()}
            >
              Submit answer
            </Button>
          ) : null}
          {sent ? (
            <span className="text-xs text-muted-foreground">
              Answer sent. The next round starts once TaskPilot receives it.
            </span>
          ) : card.notificationId === null ? (
            <span className="text-xs text-muted-foreground">Preparing the question…</span>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

/* ---------- Rounds ---------- */

const ROUND_ICONS: Record<number, { icon: typeof Clock; className: string }> = {
  [ROUND_STATE.queued]: { icon: Clock, className: "text-muted-foreground" },
  [ROUND_STATE.submitting]: { icon: LoaderCircle, className: "animate-spin text-muted-foreground" },
  [ROUND_STATE.running]: { icon: LoaderCircle, className: "animate-spin text-emerald-600" },
  [ROUND_STATE.receiptRepair]: { icon: Wrench, className: "text-amber-600" },
  [ROUND_STATE.cancelling]: { icon: LoaderCircle, className: "animate-spin text-muted-foreground" },
  [ROUND_STATE.completed]: { icon: CircleCheck, className: "text-emerald-600" },
  [ROUND_STATE.failed]: { icon: CircleX, className: "text-destructive" },
  [ROUND_STATE.cancelled]: { icon: CircleSlash, className: "text-muted-foreground" },
};

function RoundIcon({ state }: { state: number }) {
  const item = ROUND_ICONS[state] ?? { icon: Circle, className: "text-muted-foreground" };
  return <item.icon aria-hidden="true" className={cx("size-4 shrink-0", item.className)} />;
}

function RoundsTab({
  view,
  rounds,
}: {
  view: TaskPilotViewContext;
  rounds: TaskPilotRoundSummary[];
}) {
  const [expandedId, setExpandedId] = React.useState<string | null>(null);

  if (rounds.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        No rounds yet. A round starts when a matching event arrives, or when you click Run now.
      </p>
    );

  return (
    <ul className="divide-y divide-border border-y border-border">
      {rounds.map((round) => {
        const expanded = round.id === expandedId;
        const note = round.error ?? round.receiptError ?? round.summary;
        return (
          <li key={round.id}>
            <Button
              variant="ghost"
              aria-expanded={expanded}
              className="h-auto w-full items-start justify-start gap-2.5 rounded-none px-1 py-2 text-left font-normal"
              onClick={() => setExpandedId(expanded ? null : round.id)}
            >
              {expanded ? (
                <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              )}
              <RoundIcon state={round.state} />
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5 text-sm">
                  <span className="font-medium">{enumLabel(round.state, ROUND_STATE_LABELS)}</span>
                  <span className="text-xs text-muted-foreground">
                    · {enumLabel(round.trigger, ROUND_TRIGGER_LABELS)}
                    {round.attempt > 1 ? ` · attempt ${round.attempt}` : ""}
                  </span>
                </span>
                {note ? (
                  <span
                    className={cx(
                      "truncate text-xs",
                      round.error || round.receiptError
                        ? "text-destructive"
                        : "text-muted-foreground",
                    )}
                  >
                    {note}
                  </span>
                ) : null}
              </span>
              <span className="grid shrink-0 justify-items-end gap-0.5 text-xs text-muted-foreground tabular-nums">
                <span>{formatDate(round.startedAt ?? round.notBefore)}</span>
                {round.inputTokens + round.outputTokens > 0 ? (
                  <span>{formatNumber(round.inputTokens + round.outputTokens)} tokens</span>
                ) : null}
              </span>
            </Button>
            {expanded ? <RoundDetails key={round.state} view={view} roundId={round.id} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

function RoundDetails({ view, roundId }: { view: TaskPilotViewContext; roundId: string }) {
  const { api, revision, showError } = view;
  const [details, setDetails] = React.useState<TaskPilotRoundDetails | null>(null);

  React.useEffect(() => {
    let mounted = true;
    void api
      .getRound(roundId)
      .then((next) => {
        if (mounted) setDetails(next);
      })
      .catch(showError);
    return () => {
      mounted = false;
    };
  }, [api, roundId, revision, showError]);

  if (!details)
    return (
      <p role="status" className="px-7 pb-3 text-xs text-muted-foreground">
        Loading round…
      </p>
    );
  const { round } = details;

  return (
    <div className="grid gap-3 pb-3 pl-7 text-sm">
      <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Result</dt>
        <dd>{round.outcome === null ? "—" : enumLabel(round.outcome, ROUND_OUTCOME_LABELS)}</dd>
        <dt className="text-muted-foreground">Started · ended</dt>
        <dd className="tabular-nums">
          {formatDate(round.startedAt)} · {formatDate(round.endedAt)}
        </dd>
        <dt className="text-muted-foreground">Tokens in · out</dt>
        <dd className="tabular-nums">
          {formatNumber(round.inputTokens)} · {formatNumber(round.outputTokens)}
        </dd>
      </dl>
      {round.summary ? <p className="whitespace-pre-wrap">{round.summary}</p> : null}
      {round.error ? <p className="text-xs text-destructive wrap-anywhere">{round.error}</p> : null}
      {round.receiptError ? (
        <p className="text-xs text-destructive wrap-anywhere">
          Result format problem: {round.receiptError}
        </p>
      ) : null}

      <section className="grid gap-1.5">
        <h4 className="text-xs font-medium text-muted-foreground">What started this round</h4>
        {details.inputs.length === 0 ? (
          <p className="text-xs text-muted-foreground">No inputs were recorded.</p>
        ) : (
          <ul className="grid gap-2">
            {details.inputs.map((input) => (
              <li key={input.eventId} className="grid gap-1 border-l-2 border-border pl-2.5">
                <p className="flex flex-wrap items-center gap-x-2 text-xs">
                  <span className="font-medium">
                    {enumLabel(input.kind, ROUND_INPUT_KIND_LABELS)}
                  </span>
                  <span className="text-muted-foreground tabular-nums">
                    {formatDate(input.receivedAt)}
                  </span>
                  {input.link ? (
                    <Button
                      variant="link"
                      size="sm"
                      className="h-auto p-0 text-xs"
                      onClick={() =>
                        void view.extension.ui.openExternal(input.link!).catch(showError)
                      }
                    >
                      Open link
                    </Button>
                  ) : null}
                </p>
                {input.summary ? <p className="text-xs">{input.summary}</p> : null}
                <JsonDetails label="Event" value={input.event} />
                <JsonDetails label="Payload" value={input.payload} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {details.attempts.length > 0 ? (
        <section className="grid gap-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">Attempts</h4>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-muted-foreground">
                <tr className="border-b border-border text-left">
                  <th className="h-7 pr-3 font-medium">#</th>
                  <th className="h-7 pr-3 font-medium">Purpose</th>
                  <th className="h-7 pr-3 font-medium">State</th>
                  <th className="h-7 pr-3 text-right font-medium">Tokens</th>
                  <th className="h-7 font-medium">Started</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {details.attempts.map((attempt) => (
                  <React.Fragment key={`${attempt.attempt}-${attempt.turnId}`}>
                    <tr className="border-b border-border/60">
                      <td className="py-1.5 pr-3">{attempt.attempt}</td>
                      <td className="py-1.5 pr-3">
                        {enumLabel(attempt.purpose, ATTEMPT_PURPOSE_LABELS)}
                      </td>
                      <td className="py-1.5 pr-3">
                        {enumLabel(attempt.state, ATTEMPT_STATE_LABELS)}
                      </td>
                      <td className="py-1.5 pr-3 text-right">
                        {formatNumber(attempt.inputTokens + attempt.outputTokens)}
                      </td>
                      <td className="py-1.5">{formatDate(attempt.startedAt)}</td>
                    </tr>
                    {attempt.error ? (
                      <tr>
                        <td />
                        <td colSpan={4} className="pb-1.5 text-destructive wrap-anywhere">
                          {attempt.error}
                        </td>
                      </tr>
                    ) : null}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <JsonDetails label="Result block (receipt)" value={details.receipt} />
    </div>
  );
}

/* ---------- Scheduled checks ---------- */

function ChecksTab({
  view,
  reviews,
}: {
  view: TaskPilotViewContext;
  reviews: TaskPilotReviewSummary[];
}) {
  if (reviews.length === 0)
    return (
      <p className="max-w-2xl text-sm text-muted-foreground">
        No scheduled checks. The Agent can ask TaskPilot to look at this matter again later, for
        example after a deploy. Those checks appear here.
      </p>
    );

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="h-8 px-3 font-medium">Check</th>
            <th className="h-8 px-3 font-medium">Due</th>
            <th className="h-8 px-3 font-medium">Status</th>
            <th className="h-8 px-3" />
          </tr>
        </thead>
        <tbody>
          {reviews.map((review) => (
            <tr key={review.id} className="border-b border-border/60">
              <td className="px-3 py-1.5">
                <span className="block">{review.about || review.reviewKey}</span>
                {review.about ? (
                  <code className="block font-mono text-xs text-muted-foreground">
                    {review.reviewKey}
                  </code>
                ) : null}
              </td>
              <td className="px-3 py-1.5 whitespace-nowrap tabular-nums">
                {formatDate(review.dueAt)}
              </td>
              <td className="px-3 py-1.5 whitespace-nowrap">
                <StatusText
                  tone={
                    review.state === REVIEW_STATE.cancelled
                      ? "muted"
                      : review.state === REVIEW_STATE.due
                        ? "warning"
                        : "success"
                  }
                >
                  {enumLabel(review.state, REVIEW_STATE_LABELS)}
                </StatusText>
              </td>
              <td className="px-3 py-1.5 text-right">
                {review.state !== REVIEW_STATE.cancelled ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs text-destructive hover:text-destructive"
                    disabled={view.busy}
                    onClick={() =>
                      void (async () => {
                        if (!(await view.confirm("Cancel this scheduled check?", "Cancel check")))
                          return;
                        await view.run("Scheduled check cancelled", () =>
                          view.api.cancelReview({ id: review.id, version: review.version }),
                        );
                      })()
                    }
                  >
                    Cancel
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ---------- PR delivery ---------- */

function DeliveryTab({
  view,
  deliveries,
}: {
  view: TaskPilotViewContext;
  deliveries: TaskPilotDeliverySummary[];
}) {
  if (deliveries.length === 0)
    return (
      <p className="max-w-2xl text-sm text-muted-foreground">
        No pull request deliveries yet. Label a pull request{" "}
        <code className="font-mono">deliver</code>,{" "}
        <code className="font-mono">deliver-review</code> or{" "}
        <code className="font-mono">deliver-attended</code> to start one.
      </p>
    );

  return (
    <div className="grid gap-4">
      {deliveries.map((delivery) => {
        const progress = deliveryProgress(delivery.stage);
        const tone: StatusTone = progress.tone === "neutral" ? "success" : progress.tone;
        return (
          <section
            key={delivery.id}
            className="grid gap-2.5 border-b border-border pb-4 last:border-b-0"
          >
            <div className="flex flex-wrap items-center gap-2">
              <GitPullRequest className="size-4 shrink-0 text-muted-foreground" />
              <h3 className="text-sm font-medium">
                {delivery.repository}{" "}
                <span className="tabular-nums">#{delivery.pullRequestNumber}</span>
              </h3>
              <Badge variant="outline" className="text-[11px] font-normal">
                {delivery.mode === DELIVERY_MODE.reviewOnly ? "Review only" : "Full delivery"}
              </Badge>
              <StatusText tone={tone}>{progress.label}</StatusText>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto h-7 text-xs"
                onClick={() =>
                  void view.extension.ui
                    .openExternal(
                      `https://github.com/${delivery.repository}/pull/${delivery.pullRequestNumber}`,
                    )
                    .catch(view.showError)
                }
              >
                <ExternalLink />
                Open on GitHub
              </Button>
            </div>
            <ol
              aria-label="Delivery stages"
              className="flex flex-wrap items-center gap-x-1 gap-y-1.5"
            >
              {DELIVERY_STAGES.map((stage, index) => {
                const done =
                  index < progress.reached || (index === progress.reached && stage.id === "Done");
                const current = index === progress.reached && !done;
                return (
                  <li
                    key={stage.id}
                    aria-current={current ? "step" : undefined}
                    className={cx(
                      "flex items-center gap-1 text-xs",
                      done && "text-foreground",
                      current && "font-medium text-foreground",
                      !done && !current && "text-muted-foreground/70",
                    )}
                  >
                    {done ? (
                      <Check className="size-3 text-emerald-600" />
                    ) : current ? (
                      <StatusDot tone={tone} />
                    ) : null}
                    {stage.label}
                    {index < DELIVERY_STAGES.length - 1 ? (
                      <ChevronRight className="size-3 text-muted-foreground/50" />
                    ) : null}
                  </li>
                );
              })}
            </ol>
            <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
              <Sha label="Head" value={delivery.headSha} />
              <Sha label="Reviewed" value={delivery.reviewedSha} />
              <Sha label="Merged" value={delivery.mergeSha} />
            </dl>
            {delivery.lastError ? (
              <p className="text-xs text-destructive wrap-anywhere">{delivery.lastError}</p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function Sha({ label, value }: { label: string; value: string | null }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono">{value ? value.slice(0, 12) : "—"}</dd>
    </>
  );
}
