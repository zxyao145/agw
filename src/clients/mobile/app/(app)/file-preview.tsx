import { useLocalSearchParams } from "expo-router";
import React from "react";

import { FilePreviewScreen } from "@/features/files/file-preview-screen";

export default function FilePreviewRoute(): React.JSX.Element {
  const {
    projectId,
    directoryId,
    path = "",
    diff = "false",
    line,
  } = useLocalSearchParams<{
    projectId?: string;
    directoryId?: string;
    path?: string;
    diff?: string;
    line?: string;
  }>();
  return (
    <FilePreviewScreen
      projectId={projectId}
      directoryId={directoryId}
      path={path}
      diff={diff === "true"}
      initialLine={Number(line) || undefined}
    />
  );
}
