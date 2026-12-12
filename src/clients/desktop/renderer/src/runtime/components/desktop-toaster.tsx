import { Toaster } from "@agw/components";

import "./desktop-toaster.css";

export function DesktopToaster() {
  return (
    <Toaster
      className="agw-desktop-toaster"
      position="top-center"
      offset={0}
      mobileOffset={{ top: 0 }}
      visibleToasts={1}
      swipeDirections={["left", "right"]}
      richColors
      closeButton
    />
  );
}
