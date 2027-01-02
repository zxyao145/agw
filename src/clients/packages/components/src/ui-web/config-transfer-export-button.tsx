"use client";

import Link from "next/link";
import { Download } from "lucide-react";

import { Button } from "./shadcn/button";
import { APP_ROUTES } from "./app-routes";

export type ConfigTransferKind =
  | "Agent"
  | "Agentflow"
  | "Provider"
  | "Model"
  | "ModelProvider"
  | "McpServer"
  | "Skill"
  | "Installation"
  | "Connection";

export function configTransferExportHref(kind: ConfigTransferKind, id: string): string {
  const query = new URLSearchParams({ kind, id });
  return `${APP_ROUTES.importExport.href}/?${query.toString()}`;
}

export function ConfigTransferExportButton({
  kind,
  id,
  name,
}: {
  kind: ConfigTransferKind;
  id: string;
  name: string;
}) {
  return (
    <Button variant="ghost" size="icon-sm" asChild>
      <Link
        href={configTransferExportHref(kind, id)}
        prefetch={false}
        aria-label={`Export ${name}`}
        title="Export configuration"
      >
        <Download className="size-4" />
      </Link>
    </Button>
  );
}
