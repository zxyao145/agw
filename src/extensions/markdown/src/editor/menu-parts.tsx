import type { EditorView } from "@tiptap/pm/view";
import {
  CodeXml,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  Image,
  Info,
  List,
  ListOrdered,
  ListTodo,
  Minus,
  SquareCode,
  Table,
  TextQuote,
  Type,
} from "lucide-react";
import { useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";

import { ToolbarTooltip } from "../shared/editor-chrome";

// 浮层与工具条共用的部件。Parts shared by the popovers and toolbars.

const BLOCK_ICONS = {
  paragraph: Type,
  heading1: Heading1,
  heading2: Heading2,
  heading3: Heading3,
  heading4: Heading4,
  heading5: Heading5,
  heading6: Heading6,
  bulletList: List,
  orderedList: ListOrdered,
  taskList: ListTodo,
  blockquote: TextQuote,
  callout: Info,
  codeBlock: SquareCode,
  table: Table,
  horizontalRule: Minus,
  image: Image,
  rawBlock: CodeXml,
};

export function BlockIcon({ type }: { type: keyof typeof BLOCK_ICONS }) {
  const Icon = BLOCK_ICONS[type];
  return <Icon size={16} aria-hidden />;
}

/** 编辑器或浮层自身有焦点（浮层中的输入框获得焦点时浮层保持显示）。The editor or the popover itself has focus (a
 *  popover stays while its input has focus). */
export function hasFocus(view: EditorView, element: HTMLElement): boolean {
  return view.hasFocus() || element.contains(document.activeElement);
}

/**
 * 不移走编辑器焦点与选区的按钮；其余属性与 ref 传给 button，Radix 的 `asChild` 由此合并事件处理函数。
 * A button that keeps the editor's focus and selection; other props and the ref go to the button, so Radix `asChild`
 * can merge its event handlers.
 */
export function MenuButton({
  label,
  icon,
  active,
  onMouseDown,
  ...props
}: Omit<ComponentProps<"button">, "type" | "className" | "children" | "aria-pressed"> & {
  label: string;
  icon?: ReactNode;
  active?: boolean;
}) {
  const button = (
    <button
      {...props}
      type="button"
      className="menu-button"
      aria-label={icon ? label : undefined}
      aria-pressed={active}
      onMouseDown={(event) => {
        event.preventDefault();
        onMouseDown?.(event);
      }}
    >
      {icon ?? label}
    </button>
  );
  return icon ? <ToolbarTooltip label={label}>{button}</ToolbarTooltip> : button;
}

/**
 * 地址输入框：`Enter` 或 Apply 确认，`Esc` 取消；`onRemove` 存在时显示 Remove。
 * An address input: `Enter` or Apply confirms, `Esc` cancels; Remove shows when `onRemove` is given.
 */
export function AddressForm({
  label,
  initial,
  onApply,
  onRemove,
  onCancel,
  children,
}: {
  label: string;
  initial: string;
  onApply(address: string): void;
  onRemove?: () => void;
  onCancel(): void;
  children?: ReactNode;
}) {
  const [address, setAddress] = useState(initial);
  const submit = () => onApply(address.trim());
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    onCancel();
  };
  return (
    <form
      className="address-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onKeyDown={onKeyDown}
    >
      <input
        aria-label={label}
        placeholder={label}
        value={address}
        autoFocus
        onChange={(event) => setAddress(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          submit();
        }}
      />
      {children}
      <button type="button" className="menu-button" onClick={submit}>
        Apply
      </button>
      {onRemove ? (
        <button type="button" className="menu-button" onClick={onRemove}>
          Remove
        </button>
      ) : null}
    </form>
  );
}
