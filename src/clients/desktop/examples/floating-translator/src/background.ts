import { defineBackground } from "@agw/extension-sdk";

defineBackground({
  async activate(api) {
    await api.ui.createFloatingButton({
      label: "翻译",
      size: { width: 38, height: 38 },
      appearance: { icon: "Languages" },
      popup: { view: "translator", width: 460, height: 334, resizable: true },
    });
  },
});
