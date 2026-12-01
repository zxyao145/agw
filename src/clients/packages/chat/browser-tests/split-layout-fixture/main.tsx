import { createRoot } from "react-dom/client";
import ColResizeSplit from "../../src/ui-web/pages/chat/components/split-layout";

createRoot(document.getElementById("root")!).render(
  <ColResizeSplit>
    <ColResizeSplit.Left defaultPanelWidth={320}>
      <div data-testid="left-content" className="h-full" />
    </ColResizeSplit.Left>
    <ColResizeSplit.Right>
      <div data-testid="right-content" className="h-full w-full" />
    </ColResizeSplit.Right>
  </ColResizeSplit>,
);
