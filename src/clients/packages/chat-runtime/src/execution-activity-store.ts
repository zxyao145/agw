import {
  aggregateExecutionStatus,
  type ExecutionKeyParts,
  type ExecutionStatus,
} from "./execution";

export type ExecutionSessionKey = ExecutionKeyParts;
export type { ExecutionStatus } from "./execution";

export type ExecutionView = {
  visible: boolean;
  projectName?: string;
  title?: string | null;
};

export type ConversationActivity = {
  key: ExecutionSessionKey;
  status: Exclude<ExecutionStatus, "idle">;
  projectName?: string;
  title?: string | null;
};

type Activity = ExecutionView & {
  key: ExecutionSessionKey;
  activeTurn: boolean;
  status: ExecutionStatus;
};

export function isActiveExecutionStatus(status: ExecutionStatus): boolean {
  return status === "running" || status === "waiting-approval" || status === "detached";
}

export function getExecutionSessionKey(key: ExecutionSessionKey): string {
  return JSON.stringify([key.serverId, key.projectId, key.conversationId]);
}

export class ExecutionActivityStore {
  private readonly activities = new Map<string, Activity>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  public attach(key: ExecutionSessionKey, view: ExecutionView = { visible: true }): void {
    const activity = this.getOrCreate(key);
    const { projectName, title } = activity;
    activity.visible = view.visible;
    activity.projectName = view.projectName ?? projectName;
    activity.title = view.title ?? title;
    if (
      view.visible &&
      (activity.status === "completed-unread" || activity.status === "failed-unread")
    ) {
      this.setStatus(activity, "idle");
    } else if (
      activity.status !== "idle" &&
      (activity.projectName !== projectName || activity.title !== title)
    ) {
      this.emitChange();
    }
  }

  public detach(key: ExecutionSessionKey): void {
    this.getOrCreate(key).visible = false;
  }

  public turnStarted(key: ExecutionSessionKey, input?: string): void {
    const activity = this.getOrCreate(key);
    // Server 返回标题前，沿用 ProjectConversationBehavior.DeriveTitle 的首行规则。
    // Follow ProjectConversationBehavior.DeriveTitle until the Server title arrives.
    if (!activity.title && input) {
      activity.title = input
        .trim()
        .slice(0, 40)
        .split(/[\r\n]/u, 1)[0];
    }
    activity.activeTurn = true;
    this.setStatus(activity, "running");
  }

  public waitingForApproval(key: ExecutionSessionKey): void {
    this.setStatus(this.getOrCreate(key), "waiting-approval");
  }

  public turnFinished(
    key: ExecutionSessionKey,
    result: "completed" | "interrupted" | "failed",
  ): void {
    const activity = this.getOrCreate(key);
    activity.activeTurn = false;
    this.setStatus(
      activity,
      activity.visible ? "idle" : result === "failed" ? "failed-unread" : "completed-unread",
    );
  }

  public connectionClosed(key: ExecutionSessionKey, error?: Error): void {
    const activity = this.getOrCreate(key);
    const wasActive = activity.activeTurn;
    activity.activeTurn = false;
    this.setStatus(activity, wasActive ? (error ? "failed-unread" : "detached") : "idle");
  }

  public remove(key: ExecutionSessionKey): void {
    if (this.activities.delete(getExecutionSessionKey(key))) this.emitChange();
  }

  public getStatus(key: ExecutionSessionKey): ExecutionStatus {
    return this.activities.get(getExecutionSessionKey(key))?.status ?? "idle";
  }

  public isActive(key: ExecutionSessionKey): boolean {
    return this.activities.get(getExecutionSessionKey(key))?.activeTurn ?? false;
  }

  public getProjectStatus(serverId: string, projectId: string): ExecutionStatus {
    return aggregateExecutionStatus(
      [...this.activities.values()]
        .filter(
          (activity) => activity.key.serverId === serverId && activity.key.projectId === projectId,
        )
        .map((activity) => activity.status),
    );
  }

  public getConversations(): ConversationActivity[] {
    const conversations: ConversationActivity[] = [];
    for (const { key, status, projectName, title } of this.activities.values()) {
      if (status !== "idle") conversations.push({ key, status, projectName, title });
    }
    return conversations;
  }

  public getActiveCount(): number {
    return this.getConversations().filter(({ status }) => isActiveExecutionStatus(status)).length;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  public getSnapshot = (): number => this.version;

  private getOrCreate(key: ExecutionSessionKey): Activity {
    const id = getExecutionSessionKey(key);
    let activity = this.activities.get(id);
    if (!activity) {
      activity = { key, visible: false, activeTurn: false, status: "idle" };
      this.activities.set(id, activity);
    }
    return activity;
  }

  private setStatus(activity: Activity, status: ExecutionStatus): void {
    if (activity.status === status) return;
    activity.status = status;
    this.emitChange();
  }

  private emitChange(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}
