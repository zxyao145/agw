export type SidebarSelection = { repository: string; branch: string };

function selectionKey(projectId: string): string {
  return `bare-repository:${projectId}:selection`;
}

export function readSidebarSelection(projectId: string): SidebarSelection | null {
  const stored = localStorage.getItem(selectionKey(projectId));
  return stored ? (JSON.parse(stored) as SidebarSelection) : null;
}

export function saveSidebarSelection(projectId: string, selection: SidebarSelection): void {
  localStorage.setItem(selectionKey(projectId), JSON.stringify(selection));
}
