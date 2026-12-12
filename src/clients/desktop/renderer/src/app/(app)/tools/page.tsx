"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { ToolsPage } from "@agw/tools";
import { buildSettingsHref } from "@/runtime/components/app-shell-routing";

export default function Page() {
  const router = useRouter();
  const search = useSearchParams();
  return (
    <ToolsPage
      initialSearch={search.get("q") ?? ""}
      initialCategory={search.get("category") ?? ""}
      onOpen={(name, filters) => {
        const query = new URLSearchParams({ name });
        if (filters.search) query.set("q", filters.search);
        if (filters.category) query.set("category", filters.category);
        router.push(buildSettingsHref(`/tools/detail/?${query}`, search.get("returnTo") ?? ""));
      }}
    />
  );
}
