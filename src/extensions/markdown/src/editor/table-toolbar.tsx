import type { Editor } from "@tiptap/core";
import { cellAround, CellSelection } from "@tiptap/pm/tables";
import { BubbleMenu } from "@tiptap/react/menus";
import { Tooltip } from "radix-ui";
import { useCallback, useMemo, type ComponentProps } from "react";

import { inTableCell } from "./block-commands";
import { currentLink } from "./link-commands";
import { hasFocus, MenuButton } from "./menu-parts";
import { TABLE_ACTIONS } from "./table-commands";

/** 工具条跟随光标或多选的当前单元格。Follow the caret or the head cell of a cell selection. */
export function tableToolbarCell(editor: Editor): HTMLElement | null {
  const { selection } = editor.state;
  const cell =
    selection instanceof CellSelection ? selection.$headCell : cellAround(selection.$from);
  return cell ? (editor.view.nodeDOM(cell.pos) as HTMLElement) : null;
}

// BubbleMenu 的 options、shouldShow 或 getReferencedVirtualElement 换了对象时会派发一个事务，所以它们只创建一次。
// BubbleMenu dispatches a transaction whenever options, shouldShow or getReferencedVirtualElement is a new object, so
// they are created once.
const shouldShow: ComponentProps<typeof BubbleMenu>["shouldShow"] = ({ view, state, element }) =>
  (state.selection.empty || state.selection instanceof CellSelection) &&
  inTableCell(state) &&
  !currentLink(state) &&
  hasFocus(view, element);

export function TableToolbar({ editor, scroller }: { editor: Editor; scroller: HTMLElement }) {
  const referencedElement = useCallback(() => {
    const cell = tableToolbarCell(editor);
    // 单元格占据大半个编辑区时，使用 BubbleMenu 默认的光标位置。
    // Use BubbleMenu's caret position when a cell takes up most of the viewport.
    if (cell && editor.state.selection.empty && cell.offsetHeight > scroller.clientHeight / 2)
      return null;
    return cell;
  }, [editor, scroller]);
  const options = useMemo<ComponentProps<typeof BubbleMenu>["options"]>(
    () => ({
      placement: "top-start",
      offset: 4,
      flip: { padding: 8, crossAxis: false },
      shift: { padding: 4 },
      hide: true,
      scrollTarget: scroller,
    }),
    [scroller],
  );
  return (
    <BubbleMenu
      editor={editor}
      className="table-toolbar"
      options={options}
      resizeDelay={0}
      shouldShow={shouldShow}
      getReferencedVirtualElement={referencedElement}
    >
      <Tooltip.Provider delayDuration={0}>
        {TABLE_ACTIONS.map((action) => (
          <MenuButton
            key={action.title}
            label={action.title}
            icon={<action.icon size={16} aria-hidden />}
            onClick={() => {
              action.run(editor);
              editor.view.focus();
            }}
          />
        ))}
      </Tooltip.Provider>
    </BubbleMenu>
  );
}
