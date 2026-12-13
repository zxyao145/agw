import { Button } from "@agw/components";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";

import { DesktopToaster } from "../../renderer/src/runtime/components/desktop-toaster";
import "./styles.css";

const notifications = {
  Message: toast,
  Success: toast.success,
  Info: toast.info,
  Warning: toast.warning,
  Error: toast.error,
};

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
      <DesktopToaster />
    </>
  );
}

createRoot(document.getElementById("app")!).render(<App />);
