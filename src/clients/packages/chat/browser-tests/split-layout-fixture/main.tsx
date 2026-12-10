import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, Label } from "@agw/components";
import ColResizeSplit from "../../src/ui-web/pages/chat/components/split-layout";

function useFixtureState() {
  const [collapsed, setCollapsed] = useState(false);
  const [leftPresent, setLeftPresent] = useState(true);
  const [mounted, setMounted] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);

  useEffect(() => {
    const handlers = {
      collapse: () => setCollapsed(true),
      expand: () => setCollapsed(false),
      "remove-left": () => setLeftPresent(false),
      "restore-left": () => setLeftPresent(true),
      unmount: () => setMounted(false),
      mount: () => setMounted(true),
      "open-dialog": () => setDialogOpen(true),
      "close-dialog": () => setDialogOpen(false),
    };
    const controller = new AbortController();
    for (const [name, handler] of Object.entries(handlers)) {
      window.addEventListener(`split-layout:${name}`, handler, { signal: controller.signal });
    }
    return () => controller.abort();
  }, []);

  return { collapsed, leftPresent, mounted, dialogOpen, setDialogOpen };
}

function SplitLayoutFixture() {
  const { collapsed, leftPresent, mounted, dialogOpen, setDialogOpen } = useFixtureState();
  if (!mounted) return null;

  return (
    <>
      <ColResizeSplit>
        {leftPresent && (
          <ColResizeSplit.Left
            collapsed={collapsed}
            minWidth={240}
            maxWidth={420}
            defaultPanelWidth={320}
          >
            <div data-testid="left-content" className="h-full p-4">
              Left panel
            </div>
          </ColResizeSplit.Left>
        )}
        <ColResizeSplit.Right>
          <div data-testid="right-content" className="h-full w-full p-8">
            <p data-testid="selection-target" className="whitespace-nowrap">
              Selectable chat text remains available after resizing.
            </p>
          </div>
        </ColResizeSplit.Right>
      </ColResizeSplit>
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent size="fullscreen" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Fullscreen dialog</DialogTitle>
          </DialogHeader>
          <Label data-testid="dialog-selection-target" className="whitespace-nowrap">
            Visible project description label
          </Label>
        </DialogContent>
      </Dialog>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<SplitLayoutFixture />);
