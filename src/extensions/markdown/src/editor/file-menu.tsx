import { FileText } from "lucide-react";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { fileReferenceName } from "../markdown/file-reference";
import type { SuggestionMenuStore } from "./suggestion-menu";

export function FileMenu({ store }: { store: SuggestionMenuStore<string> }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useLayoutEffect(() => {
    const menu = store.element.querySelector(".file-menu");
    if (menu && menu.scrollHeight > menu.clientHeight) {
      menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    }
  }, [store, state]);
  if (!state) return null;
  const label = state.query ? "Link to file" : "Recent files";
  return createPortal(
    <div className="file-menu" role="listbox" aria-label={label} aria-busy={state.loading}>
      <div className="file-menu-label">{label}</div>
      {state.items.length === 0 && (
        <div className="file-menu-status" role="status">
          {state.loading ? "Loading…" : state.query ? "No matching files" : "Type to search files"}
        </div>
      )}
      {state.items.map((path, index) => (
        <div
          key={path}
          role="option"
          aria-selected={index === state.selected}
          className="file-menu-item"
          title={path}
          onMouseMove={() => store.select(index)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => state.choose(path)}
        >
          <FileText size={16} aria-hidden />
          <div>
            <div>{fileReferenceName(path)}</div>
            <div className="file-menu-directory">
              {path.split("/").slice(0, -1).join(" / ") || "/"}
            </div>
          </div>
        </div>
      ))}
    </div>,
    store.element,
  );
}
