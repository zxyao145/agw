"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@agw/components";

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
    <div className="w-full max-w-5xl space-y-4 px-5 py-4">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">Import &amp; Export</h1>
        <p className="text-sm text-muted-foreground">
          Transfer configurations and their dependencies using YAML.
        </p>
      </header>
      <Tabs defaultValue="export">
        <TabsList>
          <TabsTrigger value="export">Export</TabsTrigger>
          <TabsTrigger value="import">Import</TabsTrigger>
        </TabsList>
        <TabsContent value="export" className="pt-3">
          <ExportPanel />
        </TabsContent>
        <TabsContent value="import" className="pt-3">
          <ImportPanel completionTarget={completionTarget} openAuthorization={openAuthorization} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
