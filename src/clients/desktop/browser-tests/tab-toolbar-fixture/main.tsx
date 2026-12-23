import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BookOpen } from "lucide-react";
import { TooltipProvider } from "@agw/components";
import type { TabToolbarItem } from "@agw/extension-sdk";
import { FileContent, FileToolbarContext, type LineComment } from "@agw/projects";
import { TabToolbar } from "../../renderer/src/runtime/components/workspace/tab-toolbar";
import "./styles.css";

function row(actions: ReactNode) {
  return (
    <div className="agw-workspace-toolbar">
      <div className="min-w-0 flex-1 truncate">Notes</div>
      <div className="agw-workspace-file-actions">{actions}</div>
    </div>
  );
}

function App() {
  const [view, setView] = useState("history");
  const [last, setLast] = useState("");
  const [comments, setComments] = useState<LineComment[]>([]);
  const actionsOnly = location.search === "?actions";
  const items: TabToolbarItem[] = [
    { id: "graph", icon: "GitGraph", tooltip: "Graph", placement: "view", order: 2 },
    { id: "history", icon: "Clock", tooltip: "History", placement: "view", order: 1 },
    {
      id: "busy",
      icon: "Upload",
      tooltip: "Upload",
      placement: "toolbar",
      loading: true,
      order: 2,
    },
    { id: "refresh", icon: "RefreshCw", tooltip: "Refresh", placement: "toolbar", order: 1 },
    { id: "export", icon: "Download", tooltip: "Export", placement: "menu" },
    { id: "remove", icon: "Trash", tooltip: "Remove", placement: "menu", disabled: true },
  ];
  const toolbar = (menu?: ReactNode, onCloseAutoFocus?: (event: Event) => void) => (
    <TabToolbar
      items={items
        .filter((item) => !actionsOnly || item.placement === "toolbar")
        .map((item) =>
          item.placement === "view" ? { ...item, selected: view === item.id } : item,
        )}
      onSelect={(item) => {
        if (item.placement === "view") setView(item.id);
        setLast(item.id);
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {menu}
    </TabToolbar>
  );
  return (
    <TooltipProvider delayDuration={0}>
      {location.search === "?file" ? (
        <FileToolbarContext value={row}>
          <FileContent
            selectedFile="notes.md"
            isLoadingContent={false}
            contentError={null}
            onlyDiff={false}
            diffContentData={null}
            comments={comments}
            setComments={setComments}
            fileContent="# Notes"
            fileViewers={[
              {
                id: "notes",
                title: "Notes viewer",
                icon: <BookOpen />,
                unsaved: false,
                saveStatus: "saved",
                topItems: [{ id: "encoding", label: "Encoding" }],
                bottomItems: [],
                renderTabToolbar: toolbar,
              },
            ]}
            renderFileViewer={() => <h1>Notes</h1>}
            onSelectFileViewerItem={(_, id) => setLast(id)}
            onReloadFileViewer={() => setLast("reload")}
          />
        </FileToolbarContext>
      ) : (
        row(toolbar())
      )}
      <output aria-label="Last action">{last}</output>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("app")!).render(<App />);
