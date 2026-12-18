"use client";

import * as React from "react";
import { JobLogsPage, JobsPage } from "@agw/jobs";

export function JobsWorkspace() {
  const [jobId, setJobId] = React.useState<string | null>(null);

  return (
    <div className="agw-jobs-view min-h-0 flex-1 overflow-y-auto p-4 agw-scrollbar">
      {jobId ? (
        <JobLogsPage jobId={jobId} chatBasePath="/desktop/chat" onBack={() => setJobId(null)} />
      ) : (
        <JobsPage onViewLogs={setJobId} />
      )}
    </div>
  );
}
