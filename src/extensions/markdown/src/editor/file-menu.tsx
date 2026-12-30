import { FileText, Hash } from "lucide-react";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { fileReferenceName } from "../markdown/file-reference";
import type { FileSuggestion } from "./file-suggestions";
import type { SuggestionMenuStore } from "./suggestion-menu";

export function FileMenu({ store }: { store: SuggestionMenuStore<FileSuggestion> }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useLayoutEffect(() => {
    const menu = store.element.querySelector(".file-menu");
    if (menu && menu.scrollHeight > menu.clientHeight) {
      menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    }
  }, [store, state]);
  if (!state) return null;
  const notes = state.query.startsWith("[[");
  const headings = notes && state.query.includes("#");
  const label = notes
    ? headings
      ? "Headings"
      : "Notes and headings"
    : state.query
      ? "Link to file"
      : "Recent files";
  const empty = !state.query ? "Type to search files" : notes ? "No matches" : "No matching files";
  return createPortal(
    <div className="file-menu" role="listbox" aria-label={label} aria-busy={state.loading}>
      <div className="file-menu-label">
        {label}
        {notes && !headings && <span># for headings</span>}
      </div>
      {state.items.length === 0 && (
        <div className="file-menu-status" role="status">
          {state.loading ? "Loading…" : empty}
        </div>
      )}
      {state.items.map((item, index) => {
        const file = typeof item === "string";
        const path = file ? item : item.path;
        const title = file ? path : path + "#" + item.id;
        const Icon = file ? FileText : Hash;
        return (
          <div
            key={title}
            role="option"
            aria-selected={index === state.selected}
            className="file-menu-item"
            title={title}
            onMouseMove={() => store.select(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => state.choose(item)}
          >
            <Icon size={16} aria-hidden />
            <div>
              <div>{file ? fileReferenceName(path) : item.label}</div>
              <div className="file-menu-directory">
                {file
                  ? path.split("/").slice(0, -1).join(" / ") || "/"
                  : (path || "This note") + " · H" + item.level}
              </div>
            </div>
          </div>
        );
      })}
    </div>,
    store.element,
  );
}
