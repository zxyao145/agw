import * as React from "react";
import { useRemoteBranches, type BranchSource } from "../repository-refs";
import {
  Checkbox as CheckboxPrimitive,
  Dialog as DialogPrimitive,
  Popover as PopoverPrimitive,
  RadioGroup as RadioGroupPrimitive,
  Select as SelectPrimitive,
  Tabs as TabsPrimitive,
  Tooltip as TooltipPrimitive,
} from "radix-ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Group, Panel, Separator } from "react-resizable-panels";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  Cloud,
  GitBranch,
  Info,
  LoaderCircle,
  Tag,
  X,
} from "lucide-react";

// 扩展视图有固定边界，弹出层不能超出视图，与视图边缘保持该距离。
// Extension views have fixed bounds; popups cannot extend past them and keep this gap from the edges.
const POPUP_COLLISION_PADDING = 8;

export type ButtonVariant = "default" | "primary" | "ghost" | "destructive";
export type ButtonSize = "sm" | "md";

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabledReason?: string;
};

export function Button({
  className,
  variant = "default",
  size = "md",
  type = "button",
  disabledReason,
  ...props
}: ButtonProps) {
  const button = (
    <button
      type={type}
      className={["ui-button", `ui-button-${variant}`, `ui-button-${size}`, className]
        .filter(Boolean)
        .join(" ")}
      {...props}
    />
  );
  return props.disabled && disabledReason ? (
    <Tooltip content={disabledReason}>
      <span className="ui-disabled-button" tabIndex={0} aria-label={disabledReason}>
        {button}
      </span>
    </Tooltip>
  ) : (
    button
  );
}

export function Tooltip({
  children,
  content,
  delayDuration = 400,
}: {
  children: React.ReactNode;
  content: React.ReactNode;
  delayDuration?: number;
}) {
  return (
    <TooltipPrimitive.Provider delayDuration={delayDuration}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            className="ui-tooltip"
            sideOffset={5}
            collisionPadding={POPUP_COLLISION_PADDING}
          >
            {content}
            <TooltipPrimitive.Arrow className="ui-tooltip-arrow" />
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

export function IconButton({
  children,
  tooltip,
  ...props
}: ButtonProps & { "aria-label": string; tooltip: React.ReactNode }) {
  return (
    <Tooltip content={tooltip}>
      <Button className="ui-icon-button" size="sm" {...props}>
        {children}
      </Button>
    </Tooltip>
  );
}

export type BadgeTone = "neutral" | "primary" | "success" | "warning" | "danger" | "outline";

export function Badge({
  children,
  tone = "neutral",
  className,
  title,
}: {
  children: React.ReactNode;
  tone?: BadgeTone;
  className?: string;
  title?: string;
}) {
  return (
    <span
      className={["ui-badge", `ui-badge-${tone}`, className].filter(Boolean).join(" ")}
      title={title}
    >
      {children}
    </span>
  );
}

export type RefKind = "local" | "remote" | "tag" | "commit";

export function RefChip({
  children,
  kind = "local",
  checkedOut = false,
  onClick,
  tooltip,
}: {
  children: React.ReactNode;
  kind?: RefKind;
  checkedOut?: boolean;
  onClick?: () => void;
  tooltip?: string;
}) {
  const Icon = kind === "remote" ? Cloud : kind === "tag" ? Tag : GitBranch;
  const content = (
    <>
      <Icon aria-hidden="true" size={12} />
      {checkedOut && <span className="ui-ref-chip-dot" aria-label="Checked out" />}
      <span>{children}</span>
    </>
  );
  const chip = onClick ? (
    <button className={`ui-ref-chip ui-ref-chip-${kind}`} onClick={onClick}>
      {content}
    </button>
  ) : (
    <span className={`ui-ref-chip ui-ref-chip-${kind}`}>{content}</span>
  );
  return tooltip ? <Tooltip content={tooltip}>{chip}</Tooltip> : chip;
}

export type TabItem = {
  value: string;
  label: React.ReactNode;
  count?: React.ReactNode;
  disabled?: boolean;
  disabledReason?: string;
};

export function Tabs({
  items,
  value,
  onValueChange,
  label,
  variant = "underline",
}: {
  items: readonly TabItem[];
  value: string;
  onValueChange(value: string): void;
  label: string;
  variant?: "segmented" | "underline";
}) {
  return (
    <TabsPrimitive.Root value={value} onValueChange={onValueChange}>
      <TabsPrimitive.List aria-label={label} className={`ui-tabs ui-tabs-${variant}`}>
        {items.map((item) => (
          <TabsPrimitive.Trigger
            key={item.value}
            value={item.value}
            disabled={item.disabled}
            title={item.disabledReason}
            className="ui-tab"
            aria-label={typeof item.label === "string" ? item.label : undefined}
          >
            {item.label}
            {item.count !== undefined && <span className="ui-tab-count">{item.count}</span>}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  );
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  size = "sm",
  busy = false,
  cancellable = false,
  error,
  submitLabel,
  submitVariant = "primary",
  autoFocusCancel,
  submitDisabledReason,
  busyLabel = "Working…",
  cancelLabel = "Cancel",
  onSubmit,
  onCancel,
  children,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  description?: string;
  size?: "sm" | "md";
  busy?: boolean;
  cancellable?: boolean;
  error?: string;
  submitLabel?: string;
  submitVariant?: "primary" | "destructive";
  autoFocusCancel?: boolean;
  submitDisabledReason?: string;
  busyLabel?: string;
  cancelLabel?: string;
  onSubmit?: () => void;
  onCancel?: () => void;
  children: React.ReactNode;
}) {
  function requestClose(nextOpen: boolean) {
    if (!nextOpen && busy && !cancellable) return;
    if (!nextOpen) onCancel?.();
    onOpenChange(nextOpen);
  }

  function submit() {
    if (!busy && !submitDisabledReason) onSubmit?.();
  }

  const disabledReason = busy ? busyLabel : submitDisabledReason;
  const submitButton = submitLabel && (
    <Button
      variant={submitVariant}
      disabled={Boolean(disabledReason)}
      aria-description={disabledReason}
      onClick={submit}
    >
      {busy && <Spinner label={busyLabel} />}
      {busy ? busyLabel : submitLabel}
    </Button>
  );

  return (
    <DialogPrimitive.Root open={open} onOpenChange={requestClose}>
      <DialogPrimitive.Portal>
        {/* 让 Overlay 的滚动限制识别通过 Portal 渲染的下拉列表。
            Keep portaled dropdowns inside the Overlay's React tree for scroll locking. */}
        <DialogPrimitive.Overlay className="ui-dialog-overlay">
          <DialogPrimitive.Content
            className={`ui-dialog ui-dialog-${size}`}
            aria-busy={busy}
            onEscapeKeyDown={(event) => {
              if (busy && !cancellable) event.preventDefault();
            }}
            onPointerDownOutside={(event) => {
              if (busy && !cancellable) event.preventDefault();
            }}
          >
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
              onKeyDown={(event) => {
                if (
                  event.defaultPrevented ||
                  event.nativeEvent.isComposing ||
                  event.key !== "Enter" ||
                  !(event.target instanceof HTMLInputElement) ||
                  event.target.type !== "text" ||
                  event.target.closest('[role="combobox"]')
                )
                  return;
                // iframe 禁止原生提交，保留文本输入的 Enter 操作。The iframe blocks native submissions, so handle Enter for text inputs.
                event.preventDefault();
                submit();
              }}
            >
              <header className="ui-dialog-header">
                <div>
                  <DialogPrimitive.Title className="ui-dialog-title">{title}</DialogPrimitive.Title>
                  {description && (
                    <DialogPrimitive.Description className="ui-dialog-description">
                      {description}
                    </DialogPrimitive.Description>
                  )}
                </div>
                <DialogPrimitive.Close asChild>
                  <Button
                    aria-label="Close"
                    className="ui-icon-button"
                    size="sm"
                    disabled={busy && !cancellable}
                  >
                    <X size={16} />
                  </Button>
                </DialogPrimitive.Close>
              </header>
              <fieldset className="ui-dialog-fields" disabled={busy}>
                {children}
              </fieldset>
              {error && <InlineAlert tone="error">{error}</InlineAlert>}
              <footer className="ui-dialog-footer">
                <Button
                  autoFocus={autoFocusCancel}
                  disabled={busy && !cancellable}
                  onClick={() => requestClose(false)}
                >
                  {cancelLabel}
                </Button>
                {submitButton && disabledReason ? (
                  <Tooltip content={disabledReason}>
                    <span className="ui-disabled-submit" tabIndex={0}>
                      {submitButton}
                    </span>
                  </Tooltip>
                ) : (
                  submitButton
                )}
              </footer>
            </form>
          </DialogPrimitive.Content>
        </DialogPrimitive.Overlay>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export const Popover = {
  Root: PopoverPrimitive.Root,
  Trigger: PopoverPrimitive.Trigger,
  Anchor: PopoverPrimitive.Anchor,
  Content: function PopoverContent({
    children,
    className,
    ...props
  }: React.ComponentProps<typeof PopoverPrimitive.Content>) {
    return (
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          className={["ui-popover", className].filter(Boolean).join(" ")}
          collisionPadding={POPUP_COLLISION_PADDING}
          {...props}
        >
          {children}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    );
  },
};

export type RefPickerOption = {
  value: string;
  label: string;
  description?: string;
  kind?: RefKind;
  checkedOut?: string | null;
  disabled?: boolean;
  disabledReason?: string;
};

export type RefPickerGroup = {
  label: string;
  options: readonly RefPickerOption[];
};

function isFullCommitId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value);
}

export function MoreBranches({ page }: { page: ReturnType<typeof useRemoteBranches> }) {
  if (!page.hasMore) return null;
  return (
    <>
      {page.error && (
        <p role="alert" className="error">
          {page.error}
        </p>
      )}
      <Button variant="ghost" size="sm" disabled={page.loading} onClick={page.loadMore}>
        {page.loading
          ? "Loading branches…"
          : page.error
            ? "Retry loading branches"
            : "Load more branches"}
      </Button>
    </>
  );
}

export function RefPicker({
  groups: staticGroups,
  source,
  value,
  onValueChange,
  fixed,
  allowCommit = false,
  disabled = false,
  placeholder = "Select reference",
  "aria-label": ariaLabel,
}: {
  groups?: readonly RefPickerGroup[];
  source?: BranchSource & { groups(branches: BranchSource["branches"]): RefPickerGroup[] };
  value: string;
  onValueChange(value: string): void;
  fixed?: { value: string; label: string };
  allowCommit?: boolean;
  disabled?: boolean;
  placeholder?: string;
  "aria-label": string;
}) {
  const [open, setOpen] = React.useState(false);
  const [filter, setFilter] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const listId = React.useId();
  const inputRef = React.useRef<HTMLInputElement>(null);
  const page = useRemoteBranches(source, open ? filter : "", true);
  const buildGroups = source?.groups;
  const branches = source?.branches;
  const groups = React.useMemo(
    () =>
      buildGroups && branches
        ? buildGroups({ ...branches, remote: page.remote })
        : (staticGroups ?? []),
    [branches, buildGroups, page.remote, staticGroups],
  );
  const options = groups.flatMap((group) => group.options);
  const selected =
    options.find((option) => option.value === value) ??
    (allowCommit && isFullCommitId(value)
      ? { value, label: `Commit ${value.slice(0, 7)}`, kind: "commit" as const }
      : undefined);
  const label = fixed?.value === value ? fixed.label : (selected?.label ?? value) || placeholder;
  const commitOption =
    allowCommit && isFullCommitId(filter.trim())
      ? {
          value: filter.trim().toLowerCase(),
          label: `Commit ${filter.trim().slice(0, 12).toLowerCase()}`,
          kind: "commit" as const,
        }
      : null;
  const query = filter.trim().toLocaleLowerCase();
  const filteredGroups = groups
    .map((group) => ({
      ...group,
      options: group.options.filter(
        (option) =>
          !query ||
          `${option.label} ${option.value} ${option.description ?? ""}`
            .toLocaleLowerCase()
            .includes(query),
      ),
    }))
    .filter((group) => group.options.length > 0);
  if (commitOption) filteredGroups.push({ label: "Commits", options: [commitOption] });
  const filteredOptions = filteredGroups.flatMap((group) => group.options);
  const indices = new Map(filteredOptions.map((option, index) => [option, index]));

  React.useEffect(() => {
    if (open) {
      setFilter("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  if (fixed?.value === value)
    return (
      <Button className="ui-ref-picker" aria-label={ariaLabel} disabled>
        <span>{fixed.label}</span>
        <ChevronDown aria-hidden="true" size={14} />
      </Button>
    );

  function selectOption(option: RefPickerOption) {
    if (option.disabled) return;
    onValueChange(option.value);
    setOpen(false);
  }

  function moveActive(direction: -1 | 1) {
    if (filteredOptions.length === 0) return;
    let index = activeIndex;
    for (let count = 0; count < filteredOptions.length; count += 1) {
      index = (index + direction + filteredOptions.length) % filteredOptions.length;
      if (!filteredOptions[index]?.disabled) {
        setActiveIndex(index);
        return;
      }
    }
  }

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <Button className="ui-ref-picker" aria-label={ariaLabel} disabled={disabled}>
          <span>{label}</span>
          <ChevronDown aria-hidden="true" size={14} />
        </Button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          className="ui-ref-picker-content"
          align="start"
          sideOffset={4}
          collisionPadding={POPUP_COLLISION_PADDING}
        >
          <label className="ui-ref-picker-search">
            <span className="sr-only">Filter references</span>
            <input
              ref={inputRef}
              role="combobox"
              aria-label={`Filter ${ariaLabel.toLocaleLowerCase()} references`}
              aria-expanded={open}
              aria-controls={`${listId}-options`}
              aria-activedescendant={
                filteredOptions[activeIndex] ? `${listId}-option-${activeIndex}` : undefined
              }
              aria-autocomplete="list"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  moveActive(1);
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  moveActive(-1);
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  const option = filteredOptions[activeIndex];
                  if (option) selectOption(option);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setOpen(false);
                }
              }}
            />
          </label>
          <div
            id={`${listId}-options`}
            className="ui-ref-picker-options"
            role="listbox"
            aria-label={`${ariaLabel} references`}
          >
            {filteredGroups.length === 0 && !page.loading && !page.error ? (
              <p className="ui-ref-picker-empty">No references found.</p>
            ) : (
              filteredGroups.map((group) => (
                <section key={group.label} aria-label={group.label}>
                  <div className="ui-ref-picker-group-label">{group.label}</div>
                  {group.options.map((option) => {
                    const index = indices.get(option)!;
                    return (
                      <button
                        key={option.value}
                        id={`${listId}-option-${index}`}
                        type="button"
                        role="option"
                        aria-selected={value === option.value}
                        aria-disabled={option.disabled}
                        className="ui-ref-picker-option"
                        title={option.disabledReason}
                        data-active={index === activeIndex || undefined}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => selectOption(option)}
                      >
                        <span>{option.label}</span>
                        {option.description && <small>{option.description}</small>}
                        {option.checkedOut !== undefined && option.checkedOut !== null && (
                          <small>Checked out at {option.checkedOut || "Project root"}</small>
                        )}
                      </button>
                    );
                  })}
                </section>
              ))
            )}
          </div>
          <MoreBranches page={page} />
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

export function Select({ ...props }: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root {...props} />;
}

export function SelectTrigger({
  children,
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger
      className={["ui-select-trigger", className].filter(Boolean).join(" ")}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon>
        <ChevronDown size={14} />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectValue(props: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value {...props} />;
}

export function SelectContent({
  children,
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        className={["ui-select-content", className].filter(Boolean).join(" ")}
        collisionPadding={POPUP_COLLISION_PADDING}
        {...props}
      >
        <SelectPrimitive.Viewport>{children}</SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({
  children,
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      className={["ui-select-item", className].filter(Boolean).join(" ")}
      {...props}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator>
        <Check size={14} />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}

export function TextField({
  label,
  hint,
  className,
  ...props
}: React.ComponentProps<"input"> & { label?: string; hint?: string }) {
  const input = <input className={["ui-input", className].filter(Boolean).join(" ")} {...props} />;
  return label ? (
    <label className="ui-field">
      <span>{label}</span>
      {input}
      {hint && <small>{hint}</small>}
    </label>
  ) : (
    input
  );
}

export function RadioGroup({
  label,
  value,
  onValueChange,
  items,
}: {
  label: string;
  value: string;
  onValueChange(value: string): void;
  items: readonly {
    value: string;
    label: React.ReactNode;
    description?: string;
    disabled?: boolean;
  }[];
}) {
  return (
    <RadioGroupPrimitive.Root
      aria-label={label}
      value={value}
      onValueChange={onValueChange}
      className="ui-radio-group"
    >
      {items.map((item) => (
        <label key={item.value} className="ui-radio-option">
          <RadioGroupPrimitive.Item value={item.value} disabled={item.disabled}>
            <RadioGroupPrimitive.Indicator className="ui-radio-indicator" />
          </RadioGroupPrimitive.Item>
          <span>{item.label}</span>
          {item.description && <small>{item.description}</small>}
        </label>
      ))}
    </RadioGroupPrimitive.Root>
  );
}

export function Checkbox({
  ariaLabel,
  label,
  description,
  checked,
  onCheckedChange,
  disabled,
}: {
  ariaLabel?: string;
  label: React.ReactNode;
  description?: string;
  checked: boolean;
  onCheckedChange(checked: boolean): void;
  disabled?: boolean;
}) {
  return (
    <label className="ui-checkbox-option">
      <CheckboxPrimitive.Root
        aria-label={ariaLabel}
        checked={checked}
        onCheckedChange={(value) => onCheckedChange(value === true)}
        disabled={disabled}
      >
        <CheckboxPrimitive.Indicator>
          <Check size={12} />
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <span>{label}</span>
      {description && <small>{description}</small>}
    </label>
  );
}

export function useResizeHandle(size: number, atMin: boolean, atMax: boolean) {
  const [position, setPosition] = React.useState<React.CSSProperties>();
  const limit = atMin ? "Min" : atMax ? "Max" : null;
  const track = ({ clientX: x, clientY: y }: React.PointerEvent) => {
    const right = window.innerWidth - x;
    const bottom = window.innerHeight - y;
    setPosition({
      ...(right < 190 ? { right: Math.max(0, right) + 14 } : { left: Math.max(0, x) + 14 }),
      ...(bottom < 48 ? { bottom: Math.max(0, bottom) + 14 } : { top: Math.max(0, y) + 14 }),
    });
  };

  return {
    className: "ui-resize-handle",
    "data-resizing": position ? (limit ? "limit" : "active") : undefined,
    onPointerDownCapture(event: React.PointerEvent) {
      if (event.button !== 0 || !event.isPrimary) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      track(event);
    },
    onPointerMoveCapture(event: React.PointerEvent) {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) track(event);
    },
    onLostPointerCapture: () => setPosition(undefined),
    children: position && (
      <span aria-hidden="true" className="ui-resize-hint" style={position}>
        {size}px{limit && ` (${limit})`}
        {limit && <span>LIMIT</span>}
      </span>
    ),
  };
}

export function SplitPane({
  id,
  orientation = "horizontal",
  showGrip = orientation === "vertical",
  first,
  second,
  firstMinSize = 20,
  secondMinSize = 30,
  firstDefaultSize = 40,
  className,
}: {
  id: string;
  orientation?: "horizontal" | "vertical";
  showGrip?: boolean;
  first: React.ReactNode;
  second: React.ReactNode;
  firstMinSize?: React.ComponentProps<typeof Panel>["minSize"];
  secondMinSize?: number;
  firstDefaultSize?: number;
  className?: string;
}) {
  const storageKey = `bare-repository:split-pane:${id}`;
  const [firstSize, setFirstSize] = React.useState(0);
  const [secondSize, setSecondSize] = React.useState(0);
  const handle = useResizeHandle(
    firstSize,
    firstSize <= Number(firstMinSize),
    secondSize <= secondMinSize,
  );
  const [defaultLayout] = React.useState(() => {
    const saved = localStorage.getItem(storageKey);
    return saved
      ? (JSON.parse(saved) as Record<string, number>)
      : { first: firstDefaultSize, second: 100 - firstDefaultSize };
  });
  return (
    <Group
      id={storageKey}
      orientation={orientation}
      defaultLayout={defaultLayout}
      onLayoutChanged={(layout, meta) => {
        if (meta.isUserInteraction) localStorage.setItem(storageKey, JSON.stringify(layout));
      }}
      className={["ui-split-pane", `ui-split-pane-${orientation}`, className]
        .filter(Boolean)
        .join(" ")}
    >
      <Panel
        id="first"
        defaultSize={showGrip ? `${firstDefaultSize}%` : undefined}
        minSize={firstMinSize}
        className="ui-split-panel"
        onResize={showGrip ? (size) => setFirstSize(Math.round(size.inPixels)) : undefined}
      >
        {first}
      </Panel>
      <Separator
        aria-label="Resize panels"
        onDoubleClick={showGrip ? () => localStorage.removeItem(storageKey) : undefined}
        {...(showGrip ? handle : { className: "ui-split-separator" })}
      />
      <Panel
        id="second"
        minSize={secondMinSize}
        className="ui-split-panel"
        onResize={showGrip ? (size) => setSecondSize(Math.round(size.inPixels)) : undefined}
      >
        {second}
      </Panel>
    </Group>
  );
}

export function VirtualList<T>({
  items,
  renderItem,
  estimateSize,
  getItemKey,
  onEndReached,
  endReachedThreshold = 0,
  overscan = 5,
  className,
  label,
  role = "list",
}: {
  items: readonly T[];
  renderItem(item: T, index: number): React.ReactNode;
  estimateSize: number | ((index: number) => number);
  getItemKey?: (item: T, index: number) => string | number;
  onEndReached?: () => void;
  endReachedThreshold?: number;
  overscan?: number;
  className?: string;
  label: string;
  role?: "list" | "grid" | "tree";
}) {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const itemKey = React.useCallback(
    (index: number) => (getItemKey ? getItemKey(items[index]!, index) : index),
    [getItemKey, items],
  );
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: typeof estimateSize === "number" ? () => estimateSize : estimateSize,
    getItemKey: itemKey,
    overscan,
  });
  const rows = virtualizer.getVirtualItems();
  const lastIndex = rows.at(-1)?.index ?? -1;

  React.useEffect(() => {
    if (onEndReached && items.length > 0 && lastIndex >= items.length - 1 - endReachedThreshold)
      onEndReached();
  }, [endReachedThreshold, items.length, lastIndex, onEndReached]);

  return (
    <div
      ref={scrollRef}
      className={["ui-virtual-list", className].filter(Boolean).join(" ")}
      role={role}
      aria-label={label}
    >
      <div className="ui-virtual-list-content" style={{ height: virtualizer.getTotalSize() }}>
        {rows.map((row) => (
          <div
            key={row.key}
            ref={virtualizer.measureElement}
            data-index={row.index}
            role={role === "tree" ? "presentation" : role === "list" ? "listitem" : "row"}
            className="ui-virtual-list-row"
            style={{ transform: `translateY(${row.start}px)` }}
          >
            {renderItem(items[row.index]!, row.index)}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Skeleton({ className, rows = 1 }: { className?: string; rows?: number }) {
  return (
    <div
      className={["ui-skeleton-list", className].filter(Boolean).join(" ")}
      aria-busy="true"
      aria-live="polite"
    >
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className="ui-skeleton" />
      ))}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <section className="ui-empty-state" aria-label={title}>
      {icon}
      <h2>{title}</h2>
      {description && <p>{description}</p>}
      {action}
    </section>
  );
}

export function InlineAlert({
  tone = "info",
  title,
  children,
  onRetry,
  className,
}: {
  tone?: "error" | "warning" | "info";
  title?: string;
  children: React.ReactNode;
  onRetry?: () => void;
  className?: string;
}) {
  const Icon = tone === "error" ? AlertCircle : tone === "warning" ? AlertTriangle : Info;
  return (
    <div
      className={["ui-inline-alert", `ui-inline-alert-${tone}`, className]
        .filter(Boolean)
        .join(" ")}
      role={tone === "error" ? "alert" : "status"}
    >
      <Icon size={15} aria-hidden="true" />
      <div>
        {title && <strong>{title}</strong>}
        <div>{children}</div>
      </div>
      {onRetry && (
        <Button size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return <LoaderCircle className="ui-spinner" size={14} aria-label={label} role="status" />;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]}${parts.at(-1)![0]}`.toUpperCase();
}

function emailColor(email: string): number {
  let hash = 2166136261;
  for (const character of email.toLocaleLowerCase())
    hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return ((hash >>> 0) % 8) + 1;
}

export function Avatar({ name, email, title }: { name: string; email: string; title?: string }) {
  return (
    <span
      className="ui-avatar"
      style={{ "--avatar-color": `var(--graph-${emailColor(email)})` } as React.CSSProperties}
      title={title ?? name}
      aria-label={name}
    >
      {initials(name)}
    </span>
  );
}
