import {
  Blend,
  ChartNoAxesColumnIncreasing,
  FileText,
  Flower2,
  GitBranch,
  Image,
  ListChecks,
  Mountain,
  PenTool,
  Puzzle,
  Search,
  Send,
  Snowflake,
  Sun,
  Sunset,
} from "lucide-react";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Input } from "../../packages/components/src/ui-web/shadcn/input";

const icons = {
  excalidraw: PenTool,
  feishu: Send,
  git: GitBranch,
  "image-viewer": Image,
  linear: ChartNoAxesColumnIncreasing,
  markdown: FileText,
  "mountain-paper-theme": Mountain,
  "soft-theme": Blend,
  "svalbard-fjord-theme": Snowflake,
  taskpilot: ListChecks,
  "turrell-halo-theme": Sunset,
  "urushi-makie-theme": Flower2,
  "warm-minimalism-theme": Sun,
  extension: Puzzle,
};

function search(label: string) {
  return renderToStaticMarkup(
    <label className="agw-extension-search">
      <Search size={18} aria-hidden="true" />
      <Input
        type="search"
        name="q"
        className="border-0 px-0"
        placeholder={label}
        aria-label={label}
        autoComplete="off"
        aria-controls="extension-list"
      />
    </label>,
  );
}

async function renderControls() {
  const { bundledExtensionNames } =
    await import("../../desktop/scripts/build-bundled-extensions.mjs");
  process.stdout.write(
    JSON.stringify({
      bundled: bundledExtensionNames,
      search: { en: search("Search extensions by name"), zh: search("按名称搜索扩展") },
      icons: Object.fromEntries(
        Object.entries(icons).map(([slug, Icon]) => [
          slug,
          renderToStaticMarkup(<Icon aria-hidden="true" strokeWidth={1.65} />),
        ]),
      ),
    }),
  );
}

void renderControls();
