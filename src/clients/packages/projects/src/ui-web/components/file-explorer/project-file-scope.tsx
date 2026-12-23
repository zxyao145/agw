"use client";

import { createContext, useContext } from "react";
import type { ExplorerOperations } from "./explorer-operations";

export type ProjectFileScope = {
  projectId?: string;
  directoryId?: string | null;
  directoryName?: string;
  onCreate?(parent: string, type: "file" | "directory"): void;
  operations?: ExplorerOperations;
};

export const ProjectFileScopeContext = createContext<ProjectFileScope>({});
export const useProjectFileScope = () => useContext(ProjectFileScopeContext);
