"use client";

import { Download, Upload } from "lucide-react";

import { Tabs, TabsContent, TabsList, TabsTrigger, cn } from "@agw/components";

import { ExportPanel } from "./export-panel";
import { ImportPanel } from "./import-panel";

type ConfigTransferPageProps = {
  completionTarget?: "Web" | "Desktop";
  openAuthorization?: (url: string) => void | Promise<void>;
};

function redirectToAuthorization(url: string): void {
  window.location.assign(url);
}

export default function ConfigTransferPage({
  completionTarget = "Web",
  openAuthorization = redirectToAuthorization,
}: ConfigTransferPageProps) {
  return (
    <div
      className={cn("@container w-full max-w-6xl space-y-4", completionTarget === "Web" && "p-4")}
    >
      <Tabs defaultValue="export" className="space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="min-w-0 space-y-0.5">
            <h1 className="text-xl font-semibold tracking-tight">Import &amp; Export</h1>
            <p className="text-13 text-muted-foreground">
              Transfer configurations and their dependencies using YAML.
            </p>
          </div>
          <TabsList className="h-8 p-0.5">
            <TabsTrigger value="export" className="h-7 gap-1.5 px-3 text-xs">
              <Download className="size-3.5" aria-hidden="true" />
              Export
            </TabsTrigger>
            <TabsTrigger value="import" className="h-7 gap-1.5 px-3 text-xs">
              <Upload className="size-3.5" aria-hidden="true" />
              Import
            </TabsTrigger>
          </TabsList>
        </header>

        <TabsContent value="export" className="mt-0">
          <ExportPanel />
        </TabsContent>
        <TabsContent value="import" className="mt-0">
          <ImportPanel completionTarget={completionTarget} openAuthorization={openAuthorization} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
