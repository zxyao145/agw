"use client";

import { useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ToolDetailPage } from "@agw/tools";
import { buildSettingsHref } from "@/runtime/components/app-shell-routing";
import { useExtensionRuntime } from "@/runtime/extensions/extension-host-provider";

const FEISHU_EXTENSION_ID = "019a4c17-5f00-7a80-8b3d-2b732f48f112";
const subscribeWithoutHost = () => () => undefined;

export default function Page() {
  const router = useRouter();
  const search = useSearchParams();
  const returnTo = search.get("returnTo") ?? "";
  const host = useExtensionRuntime()?.host;
  const feishu = useSyncExternalStore(
    host?.subscribe ?? subscribeWithoutHost,
    () =>
      host
        ?.getSnapshot()
        .extensions.find(
          (extension) =>
            extension.extensionId === FEISHU_EXTENSION_ID &&
            extension.installed.serverAvailable === true &&
            extension.installed.manifest?.contributes?.settings?.entry,
        ),
    () => undefined,
  );
  const feishuActive = feishu?.status === "active";
  const feishuHref = feishuActive
    ? `/extensions/settings/?${new URLSearchParams({ id: feishu.id })}`
    : "/extensions/";
  return (
    <ToolDetailPage
      name={search.get("name") ?? ""}
      feishuSetup={
        feishu
          ? {
              active: feishuActive,
              open: () => router.push(buildSettingsHref(feishuHref, returnTo)),
            }
          : undefined
      }
      onBack={() => {
        const query = new URLSearchParams(search.toString());
        query.delete("name");
        router.push(buildSettingsHref(`/tools/?${query}`, returnTo));
      }}
    />
  );
}
