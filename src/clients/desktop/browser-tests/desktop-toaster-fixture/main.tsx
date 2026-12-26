import { Button, Input } from "@agw/components";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";

import { DesktopToaster } from "../../renderer/src/runtime/components/desktop-toaster";
import { HostOverlayTracker } from "../../renderer/src/runtime/extensions/host-overlay-tracker";
import "./styles.css";

const notifications = {
  Message: toast,
  Success: toast.success,
  Info: toast.info,
  Warning: toast.warning,
  Error: toast.error,
};

function trackEditor(element: HTMLElement | null) {
  if (!element || location.search !== "?native") return;
  const tracker = new HostOverlayTracker(document, (ids) => {
    element.dataset.obscured = String(ids.has("editor"));
  });
  tracker.setFrameElement("editor", element);
  tracker.start();
  return () => tracker.stop();
}

function App() {
  const [count, setCount] = useState(0);
  return (
    <>
      <header className="agw-titlebar justify-center">
        <Button size="sm" onClick={() => setCount((value) => value + 1)}>
          Open project
        </Button>
      </header>
      <output aria-label="Project opens">{count}</output>
      {Object.entries(notifications).map(([name, notify]) => (
        <Button
          key={name}
          size="sm"
          onClick={() => notify(`${name} notification`, { duration: Infinity })}
        >
          {name}
        </Button>
      ))}
      <Button
        size="sm"
        onClick={() =>
          toast.error("A long notification message. ".repeat(60), { duration: Infinity })
        }
      >
        Long message
      </Button>
      <Button
        size="sm"
        onClick={() =>
          toast.info("Action notification", {
            duration: Infinity,
            action: {
              label: "Open project from toast",
              onClick: () => setCount((value) => value + 1),
            },
          })
        }
      >
        Message with action
      </Button>
      <section
        aria-label="Editor"
        className="fixed inset-x-0 top-[76px] bottom-0 overflow-auto"
        ref={trackEditor}
      >
        <div className="flex h-[200vh] flex-col items-center pt-6">
          <Button size="sm" onClick={() => setCount((value) => value + 1)}>
            Open from editor
          </Button>
          <Input
            aria-label="Rule name"
            onKeyDown={(event) => {
              if (event.key === "Enter") toast.success("Rule saved", { duration: Infinity });
            }}
          />
        </div>
      </section>
      <DesktopToaster />
    </>
  );
}

createRoot(document.getElementById("app")!).render(<App />);
