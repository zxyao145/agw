import type { RepositoryChange } from "@agw/extension-sdk";

export interface StageAction {
  repository: string;
  branch: string;
  staged: boolean;
  path?: string;
  directory?: boolean;
}

export function reconcileChanges(previous: RepositoryChange[], next: RepositoryChange[]) {
  if (previous.length !== next.length) return next;
  return previous.every(
    (change, index) =>
      change.path === next[index].path &&
      change.status === next[index].status &&
      change.stagedStatus === next[index].stagedStatus &&
      change.unstagedStatus === next[index].unstagedStatus,
  )
    ? previous
    : next;
}

function affectsPath(action: StageAction, path: string) {
  return (
    action.path === undefined ||
    action.path === path ||
    (action.directory === true && path.startsWith(`${action.path}/`))
  );
}

export function previewStaging(changes: RepositoryChange[], actions: StageAction[]) {
  if (!actions.length) return changes;
  return changes.map((change) => {
    let { stagedStatus, unstagedStatus } = change;
    for (const action of actions) {
      if (!affectsPath(action, change.path)) continue;
      if (action.staged && unstagedStatus) {
        stagedStatus = unstagedStatus === "untracked" ? "added" : stagedStatus || unstagedStatus;
        unstagedStatus = null;
      } else if (!action.staged && stagedStatus) {
        unstagedStatus = stagedStatus === "added" ? "untracked" : unstagedStatus || stagedStatus;
        stagedStatus = null;
      }
    }
    return { ...change, stagedStatus, unstagedStatus };
  });
}

export class StagingQueue {
  private tail = Promise.resolve();
  private readonly writes = new Map<StageAction, Promise<void>>();

  enqueue(action: StageAction, operation: () => Promise<void>) {
    const result = this.tail.then(operation);
    const finish = () => {
      this.writes.delete(action);
    };
    this.tail = result.then(finish, finish);
    this.writes.set(action, this.tail);
    return result;
  }

  waitForPath(repository: string, branch: string, path: string) {
    let last;
    for (const [action, write] of this.writes) {
      if (action.repository === repository && action.branch === branch && affectsPath(action, path))
        last = write;
    }
    return last;
  }
}
