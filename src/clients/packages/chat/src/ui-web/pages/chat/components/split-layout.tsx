import { cn } from "@agw/components";
import { GripVertical } from "lucide-react";
import React, { FC, ReactElement } from "react";

export interface ColSplitProps {
  children: React.ReactNode;
}

interface SlotProps {
  children: React.ReactNode;
}

interface LeftSlotProps extends SlotProps {
  minWidth?: number;
  maxWidth?: number;
  /** 折叠态下左列收窄到内容宽度，并隐藏拖拽手柄。 */
  collapsed?: boolean;
  defaultPanelWidth?: number;
}

// 定义组件类型，包含命名插槽
interface ColResizeSplitComponent extends FC<ColSplitProps> {
  Left: FC<LeftSlotProps>;
  Right: FC<SlotProps>;
}

const ColResizeSplit: ColResizeSplitComponent = ({ children }: ColSplitProps) => {
  // 拆分 children，找到 left 和 right
  let left: React.ReactNode = null;
  let right: React.ReactNode = null;
  let leftProps: LeftSlotProps = { children: null };
  let rightProps: SlotProps = { children: null };

  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;

    // 这里做类型断言
    const element = child as ReactElement<SlotProps>;

    if (element.type === ColResizeSplit.Left) {
      leftProps = element.props as LeftSlotProps;
      left = leftProps.children;
    } else if (element.type === ColResizeSplit.Right) {
      rightProps = element.props;
      right = rightProps.children;
    }
  });

  const [isResizing, setIsResizing] = React.useState(false);
  const resizeRef = React.useRef<HTMLDivElement>(null);
  const activePointer = React.useRef<{
    pointerId: number;
    handle: HTMLDivElement;
    grabOffset: number;
  } | null>(null);
  const isMounted = React.useRef(false);
  const [panelWidth, setPanelWidth] = React.useState(leftProps?.defaultPanelWidth ?? 320);
  const finishResize = React.useCallback((pointerId?: number) => {
    const session = activePointer.current;
    if (!session || (pointerId !== undefined && session.pointerId !== pointerId)) return;

    activePointer.current = null;
    if (isMounted.current) setIsResizing(false);
    if (session.handle.hasPointerCapture(session.pointerId)) {
      session.handle.releasePointerCapture(session.pointerId);
    }
  }, []);

  const canResize = Boolean(left) && !leftProps.collapsed;

  React.useLayoutEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
      finishResize();
    };
  }, [finishResize]);

  React.useLayoutEffect(() => {
    if (!canResize) finishResize();
  }, [canResize, finishResize]);

  React.useEffect(() => {
    if (!isResizing) return;

    const handleWindowBlur = () => finishResize();
    window.addEventListener("blur", handleWindowBlur);
    return () => window.removeEventListener("blur", handleWindowBlur);
  }, [finishResize, isResizing]);

  return (
    // 作为横向 flex 子项时 min-w-0 让宽度不被内容撑大（例如源码视图中的长行）。
    // As a flex item in a row, min-w-0 keeps content (such as long source lines) from widening it.
    <div
      className={cn(
        "flex flex-col flex-1 min-w-0 min-h-0 h-full",
        isResizing && "cursor-col-resize select-none",
      )}
    >
      <div className="w-full flex flex-1 flex-row min-h-0 h-full">
        {left && (
          <>
            <div
              className="flex flex-col min-h-0 overflow-hidden h-full"
              ref={resizeRef}
              style={{ width: leftProps.collapsed ? "auto" : panelWidth }}
            >
              {left}
            </div>
            {/* 拖拽手柄：显示 1px 的线，两侧各 2px 透明区域也可拖拽。手柄占用布局宽度，Desktop 中 extension 的
                WebContentsView 按相邻占位区域定位，不会盖住这 5px。
                Resize handle: a 1px visible line with a 2px transparent grab area on each side. It takes layout
                width, so Desktop extension WebContentsViews, placed over the neighbouring slots, never cover these 5px. */}
            {leftProps.collapsed ? null : (
              <div
                data-testid="split-resize-handle"
                className={cn(
                  "group relative z-20 flex w-[5px] shrink-0 cursor-col-resize select-none touch-none items-center justify-center before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-primary/10 before:transition-colors hover:before:bg-primary/30",
                  isResizing && "before:bg-primary/30",
                )}
                onPointerDown={(e) => {
                  if (
                    activePointer.current ||
                    !e.isPrimary ||
                    (e.pointerType === "mouse" && e.button !== 0)
                  )
                    return;

                  const leftElement = resizeRef.current;
                  const container = leftElement?.parentElement;
                  if (!leftElement || !container) return;

                  const grabOffset = e.clientX - leftElement.getBoundingClientRect().right;
                  const handle = e.currentTarget;
                  handle.setPointerCapture(e.pointerId);
                  if (!handle.hasPointerCapture(e.pointerId)) return;

                  activePointer.current = { pointerId: e.pointerId, handle, grabOffset };
                  e.preventDefault();
                  setIsResizing(true);
                }}
                onPointerMove={(e) => {
                  const session = activePointer.current;
                  if (!session || session.pointerId !== e.pointerId) return;

                  const container = resizeRef.current?.parentElement;
                  if (!container) {
                    finishResize(e.pointerId);
                    return;
                  }

                  const containerRect = container.getBoundingClientRect();
                  const newWidth = e.clientX - containerRect.left - session.grabOffset;
                  const minWidth = leftProps?.minWidth ?? 200;
                  const maxWidth = leftProps?.maxWidth ?? containerRect.width - 200;
                  setPanelWidth(Math.max(minWidth, Math.min(maxWidth, newWidth)));
                }}
                onPointerUp={(e) => finishResize(e.pointerId)}
                onPointerCancel={(e) => finishResize(e.pointerId)}
                onLostPointerCapture={(e) => finishResize(e.pointerId)}
              >
                <GripVertical className="h-4 w-4 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity" />
              </div>
            )}
          </>
        )}

        <div className="flex flex-1 min-h-0 overflow-hidden h-full">{right}</div>
      </div>
    </div>
  );
};

// 定义命名插槽组件
ColResizeSplit.Left = ({ children }) => children;
ColResizeSplit.Right = ({ children }) => children;

export default ColResizeSplit;
