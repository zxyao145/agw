import * as React from "react";
import { Button, Label, SelectContent } from "@agw/extension-sdk/ui";
import {
  CircleAlert,
  FolderKanban,
  GitPullRequest,
  ListChecks,
  MessageCircleQuestion,
  Radio,
  X,
} from "lucide-react";

import type { StatusTone } from "./matter-status";
import type { JsonValue } from "./types";

export function cx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

const DOT_TONES: Record<StatusTone, string> = {
  danger: "bg-destructive",
  warning: "bg-amber-500",
  success: "bg-emerald-500",
  muted: "bg-muted-foreground/40",
};

export function StatusDot({ tone, className }: { tone: StatusTone; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx("inline-block size-2 shrink-0 rounded-full", DOT_TONES[tone], className)}
    />
  );
}

export function StatusText({ tone, children }: { tone: StatusTone; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <StatusDot tone={tone} />
      {children}
    </span>
  );
}

export function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    date,
  );
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value);
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="grid max-w-xl content-start gap-2 px-4 py-6">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children ? <div className="text-sm text-muted-foreground">{children}</div> : null}
      {action ? <div className="pt-1">{action}</div> : null}
    </div>
  );
}

export function SelectMenu({ children }: { children: React.ReactNode }) {
  return (
    <SelectContent
      position="popper"
      align="start"
      sideOffset={2}
      className="w-(--radix-select-trigger-width)"
    >
      {children}
    </SelectContent>
  );
}

export function Field({
  id,
  label,
  hint,
  error,
  className,
  children,
}: {
  id: string;
  label: string;
  hint?: React.ReactNode;
  error?: string | undefined;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cx("grid min-w-0 content-start gap-1.5", className)}>
      <Label htmlFor={id} className="text-xs font-medium">
        {label}
      </Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

export function FormSection({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="grid gap-3 border-b border-border pb-4 last:border-b-0">
      <div className="grid gap-0.5">
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      {children}
    </section>
  );
}

export function JsonDetails({ label, value }: { label: string; value: JsonValue | null }) {
  if (value === null) return null;
  return (
    <details className="group text-xs">
      <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">
        {label}
      </summary>
      <pre className="mt-1.5 max-h-80 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">
        {JSON.stringify(value, null, 2)}
      </pre>
    </details>
  );
}

export function ErrorBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 border-b border-border bg-destructive/10 px-4 py-2 text-sm text-destructive"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0 flex-1 wrap-anywhere">{message}</p>
      <Button
        variant="ghost"
        size="icon-sm"
        className="-my-1 size-6 text-destructive hover:text-destructive"
        aria-label="Dismiss"
        onClick={onDismiss}
      >
        <X />
      </Button>
    </div>
  );
}

const GUIDE_STEPS = [
  {
    icon: Radio,
    title: "Add an event source",
    text: "In the Events view on the left, add a source such as a GitHub webhook or an HTTP poll. Copy its ID.",
  },
  {
    icon: ListChecks,
    title: "Create a rule",
    text: "Choose which events to watch, which Agent handles them, in which Project, and with what instructions.",
  },
  {
    icon: FolderKanban,
    title: "Events become matters",
    text: "Each event is filed under a matter, such as one GitHub issue. A matter handles its events one round at a time.",
  },
  {
    icon: MessageCircleQuestion,
    title: "Answer when asked",
    text: "Each round runs the Agent once. When it needs a decision it asks you here, and your answer starts the next round.",
  },
] as const;

export function HowItWorks({ action }: { action?: React.ReactNode }) {
  return (
    <section aria-labelledby="taskpilot-guide-heading" className="grid gap-3">
      <div className="grid gap-0.5">
        <h2 id="taskpilot-guide-heading" className="text-sm font-semibold">
          How TaskPilot works
        </h2>
        <p className="text-xs text-muted-foreground">
          TaskPilot keeps an Agent working on things that change over time, and asks you when a
          decision is needed.
        </p>
      </div>
      <ol className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {GUIDE_STEPS.map((step, index) => (
          <li key={step.title} className="flex min-w-0 gap-2.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground">
              <step.icon className="size-3.5" />
            </span>
            <div className="grid min-w-0 gap-0.5">
              <p className="text-sm font-medium">
                <span className="text-muted-foreground tabular-nums">{index + 1}.</span>{" "}
                {step.title}
              </p>
              <p className="text-xs text-muted-foreground">{step.text}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <GitPullRequest className="size-3.5 shrink-0" />
        PR delivery rules review, wait for checks, merge and verify pull requests labelled
        <code className="font-mono">deliver</code>.
      </p>
      {action ? <div>{action}</div> : null}
    </section>
  );
}
