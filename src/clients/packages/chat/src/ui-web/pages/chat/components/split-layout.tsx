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
  // 按下时鼠标与左列右边缘的距离，拖动中保持不变，左列边缘不会跳到鼠标位置。
  // The pointer's distance from the left column's edge at press time; kept while dragging so the edge does not jump.
  const grabOffset = React.useRef(0);
  const [panelWidth, setPanelWidth] = React.useState(leftProps?.defaultPanelWidth ?? 320);
  // Handle resize
  React.useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizing) return;

      const containerRect = resizeRef.current?.parentElement?.getBoundingClientRect();
      if (!containerRect) return;

      const newWidth = e.clientX - containerRect.left - grabOffset.current;
      const minWidth = leftProps?.minWidth ?? 200;
      const maxWidth = leftProps?.maxWidth ?? containerRect.width - 200;

      setPanelWidth(Math.max(minWidth, Math.min(maxWidth, newWidth)));
    };

    const handleMouseUp = () => {
      setIsResizing(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    if (isResizing) {
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      document.addEventListener("mousemove", handleMouseMove);
      document.addEventListener("mouseup", handleMouseUp);
    }

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isResizing]);

  return (
    // 作为横向 flex 子项时 min-w-0 让宽度不被内容撑大（例如源码视图中的长行）。
    // As a flex item in a row, min-w-0 keeps content (such as long source lines) from widening it.
    <div className="flex flex-col flex-1 min-w-0 min-h-0 h-full">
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
                className={cn(
                  "group relative z-20 flex w-[5px] shrink-0 cursor-col-resize items-center justify-center before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-primary/10 before:transition-colors hover:before:bg-primary/30",
                  isResizing && "before:bg-primary/30",
                )}
                onMouseDown={(e) => {
                  e.preventDefault();
                  grabOffset.current = e.clientX - resizeRef.current!.getBoundingClientRect().right;
                  setIsResizing(true);
                }}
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
