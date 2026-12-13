import { Toaster } from "@agw/components";

import "./desktop-toaster.css";

const offset = { top: 100 };

export function DesktopToaster() {
  return (
    <Toaster
      className="agw-desktop-toaster"
      position="top-center"
      offset={offset}
      mobileOffset={offset}
      visibleToasts={1}
      swipeDirections={["left", "right"]}
      richColors
      closeButton
    />
  );
}
