import * as React from "react";
import type { ConversationRenderItem } from "@agw/chat-core";

/** List-owned expansion survives virtual row unmounts, but never crosses conversations. */
export function useWorkSummary(items: readonly ConversationRenderItem[], conversationKey = "") {
  const [state, setState] = React.useState(() => ({
    conversationKey,
    expandedKeys: new Set<string>(),
  }));
  const { rows, expandedKeys } = React.useMemo(() => {
    const keys = state.conversationKey === conversationKey ? state.expandedKeys : new Set<string>();
    if (keys.size === 0) return { rows: items, expandedKeys: keys };

    const rows: ConversationRenderItem[] = [];
    const visible = new Set<string>();
    for (const item of items) {
      rows.push(item);
      if (item.type !== "work-summary" || !keys.has(item.key)) continue;
      visible.add(item.key);
      for (const child of item.items) rows.push(child);
    }
    return { rows, expandedKeys: visible.size === keys.size ? keys : visible };
  }, [state, conversationKey, items]);

  // 保留现有 Result 的展开状态，清理已移除区域和其他会话的状态。
  // Preserve expansion for existing Results and discard removed or other-conversation keys.
  React.useEffect(() => {
    setState((current) =>
      current.conversationKey === conversationKey && current.expandedKeys.size === expandedKeys.size
        ? current
        : { conversationKey, expandedKeys },
    );
  }, [conversationKey, expandedKeys]);

  const toggleWorkSummary = React.useCallback(
    (key: string) => {
      setState((current) => {
        const next = new Set(
          current.conversationKey === conversationKey ? current.expandedKeys : [],
        );
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return { conversationKey, expandedKeys: next };
      });
    },
    [conversationKey],
  );
  return { rows, expandedKeys, toggleWorkSummary };
}
