import { apiGet } from "@agw/api";
import { queryOptions } from "@agw/components/query";

export const projectListQuery = queryOptions({
  queryKey: ["projects"] as const,
  queryFn: ({ signal }) => apiGet("/api/projects", { signal }),
  staleTime: 5_000,
});
