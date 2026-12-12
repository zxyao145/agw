"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { ToolDetailPage } from "@agw/tools";
import { buildSettingsHref } from "@/runtime/components/app-shell-routing";

export default function Page() {
  const router = useRouter();
  const search = useSearchParams();
  return (
    <ToolDetailPage
      name={search.get("name") ?? ""}
      onBack={() => {
        const query = new URLSearchParams(search.toString());
        query.delete("name");
        router.push(buildSettingsHref(`/tools/?${query}`, search.get("returnTo") ?? ""));
      }}
    />
  );
}
