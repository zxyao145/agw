import type { ModelProviderOption } from "./models";

/** 项目目录或其子目录中的主工作副本。A main checkout in the Project directory or one of its subdirectories. */
export interface WorkspaceRepository {
  name: string;
  /** 相对 Project 的目录；空字符串表示 Project 根目录。The directory relative to the Project; empty for the Project root. */
  path: string;
  /** 远程默认分支；没有 origin/HEAD 时为当前分支。The remote default branch, or the current branch without origin/HEAD. */
  defaultBranch: string;
  /** 当前分支；分离 HEAD 时为空。The current branch; empty when HEAD is detached. */
  branch: string;
  dirty: boolean;
  /** 相对上游的提交数；没有上游时为 null。Commits relative to the upstream; null without one. */
  ahead: number | null;
  behind: number | null;
  /** 读取失败的原因；非空时其他字段不可信。Why reading failed; other fields are unreliable when set. */
  error: string | null;
}

/** feature 中的 worktree。A worktree in a feature. */
export interface FeatureRepository {
  name: string;
  /** 相对 Project 的 worktree 目录。The worktree directory relative to the Project. */
  path: string;
  branch: string;
  dirty: boolean;
  /** 相对主工作副本默认分支的提交数。Commits relative to the root checkout's default branch. */
  ahead: number;
  behind: number;
  error: string | null;
}

export interface WorkspaceFeature {
  name: string;
  repositories: FeatureRepository[];
}

export interface RepositoryWorkspaceState {
  repositories: WorkspaceRepository[];
  features: WorkspaceFeature[];
}

export interface RepositorySnapshot {
  state: RepositoryWorkspaceState;
  repository: string | null;
  branch: string | null;
  branches: RepositoryBranchList | null;
  tree: RepositoryTree | null;
  changes: RepositoryChange[];
}

export type RepositoryEvent = "ready" | "files" | "refs";

/** 分支中的目录项；路径相对仓库根目录。A directory entry of a branch; the path is relative to the repository. */
export interface RepositoryTreeEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface RepositoryTree {
  /**
   * 检出该分支的目录（相对 Project 根目录），此时条目来自磁盘；空字符串表示 Project 根目录，null 时条目来自提交。
   * Where the branch is checked out (relative to the Project root), with entries from the disk; an empty string
   * means the Project root, and null means the entries come from the commit.
   */
  checkout: string | null;
  entries: RepositoryTreeEntry[];
}

export type RepositoryChangeStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "conflicted";

export interface RepositoryChange {
  path: string;
  status: RepositoryChangeStatus;
  stagedStatus: RepositoryChangeStatus | null;
  unstagedStatus: RepositoryChangeStatus | null;
}

/** 已提交的文件内容；二进制或过大时 content 为 null。Committed file content; null for binary or oversized files. */
export interface RepositoryBlob {
  content: string | null;
  size: number;
  isBinary: boolean;
  tooLarge: boolean;
}

export interface RepositoryBranch {
  name: string;
  head: string;
  subject: string;
  committedAt: string;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  upstreamGone: boolean;
  checkout: string | null;
  checkedOutOutsideProject: boolean;
  linkedWorktreePaths: string[];
}

export interface RepositoryBranchList {
  defaultBranch: string;
  local: RepositoryBranch[];
  remote: RepositoryBranch[];
  /** 分支按本地、远程顺序分页。Pages list local branches first, followed by remote branches. */
  hasMore: boolean;
}

export interface RepositoryRef {
  name: string;
  kind: "local" | "remote" | "tag";
}

export interface RepositoryCommit {
  id: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  committerName: string;
  committerEmail: string;
  committedAt: string;
  subject: string;
  refs: RepositoryRef[];
}

export interface RepositoryLog {
  head: string;
  commits: RepositoryCommit[];
  hasMore: boolean;
}

export interface RepositoryLogFilter {
  author?: string;
  message?: string;
  content?: string;
  path?: string;
}

export interface RepositoryLineDiff {
  version: string;
  lines: { kind: "+" | "-" | " "; text: string }[];
}

export interface RepositoryRebaseStep {
  commit: string;
  action: "pick" | "reword" | "squash" | "fixup" | "drop";
  message?: string;
}

export type RepositoryHistoryEdit = { branch: string; expectedHead: string; commit: string } & (
  | { action: "reset"; mode: "soft" | "mixed" | "hard" }
  | { action: "rebase"; steps: RepositoryRebaseStep[] }
  | { action: "drop" | "revert" }
);

export type RepositoryRefEdit = { name: string } & (
  | { action: "create-tag" | "rename-branch" | "add-remote" | "rename-remote"; value: string }
  | { action: "set-upstream"; value?: string }
  | { action: "remove-remote" | "delete-tag" }
  | { action: "push-tag"; remote: string; proxyUrl?: string }
  | { action: "delete-remote-branch"; value: string; proxyUrl?: string }
);

export interface RepositoryCommitFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed" | "copied" | "typeChanged";
  additions: number | null;
  deletions: number | null;
}

export interface RepositoryCommitDetail {
  commit: RepositoryCommit;
  message: string;
  base: string | null;
  files: RepositoryCommitFile[];
  filesTruncated: boolean;
}

export interface RepositoryFileDiff {
  base: string | null;
  isBinary: boolean;
  tooLarge: boolean;
  patch: string | null;
}

export interface RepositoryCompareCommit extends RepositoryCommit {
  equivalent: boolean;
}

export interface RepositoryCompareSide {
  ref: string;
  head: string;
  count: number;
  commits: RepositoryCompareCommit[];
  truncated: boolean;
}

export interface RepositoryCompare {
  left: RepositoryCompareSide;
  right: RepositoryCompareSide;
  mergeBase: Pick<RepositoryCommit, "id" | "subject" | "committedAt"> | null;
}

export type RepositoryFastForward = "allow" | "never" | "only";

export interface RepositoryBranchUpdate {
  branch: string;
  before: string;
  after: string;
  created: string[];
}

interface RepositoryInput {
  projectId: string;
  repository: string;
}

export type RepositoryCommitMessageModel = ModelProviderOption;

export interface RepositoryWorkspaceApi {
  /** 这些方法需要 project.repositories；项目所有权由 Server 校验。Requires project.repositories; the Server checks project ownership. */
  get(projectId: string): Promise<RepositoryWorkspaceState>;
  snapshot(input: {
    projectId: string;
    repository?: string;
    branch?: string;
    fresh?: boolean;
  }): Promise<RepositorySnapshot>;
  /** 监听至取消或连接断开。Observe until cancelled or disconnected. */
  watch(
    projectId: string,
    listener: (event: RepositoryEvent) => void,
    signal: AbortSignal,
  ): Promise<void>;
  /** `intoRoot` 默认为 false；子目录的 `name` 省略时从 URL 推导。`intoRoot` defaults to false; a subdirectory's `name` is derived from the URL when omitted. */
  clone(
    input: { projectId: string; url: string; name?: string; intoRoot?: boolean; proxyUrl?: string },
    options?: { signal?: AbortSignal },
  ): Promise<RepositoryWorkspaceState>;
  createFeature(input: {
    projectId: string;
    /** 新 feature 名称，前缀 `yyMMdd-`。The new feature name, prefixed with `yyMMdd-`. */
    name?: string;
    /** 向已有 feature 添加仓库；省略时创建新的 feature。Add repositories to an existing feature; otherwise create one. */
    feature?: string;
    /** 客户端当地日期，YYYY-MM-DD；省略时使用 UTC 日期。Client local date, YYYY-MM-DD; defaults to the UTC date. */
    date?: string;
    repositories: string[];
  }): Promise<RepositoryWorkspaceState>;
  /** 删除 feature 的 worktrees 及其 Git 登记信息，保留分支。Removes a feature's worktrees and Git registrations, preserving branches. */
  deleteFeature(input: {
    projectId: string;
    feature: string;
    /** 丢弃 worktrees 中未提交的改动。Discard uncommitted changes in the worktrees. */
    discardChanges?: boolean;
  }): Promise<RepositoryWorkspaceState>;
  /** 移除指定的 worktree，保留分支。Removes the specified worktree and keeps its branch. */
  removeWorktree(input: RepositoryInput & { checkout: string }): Promise<RepositoryWorkspaceState>;
  switchBranch(input: {
    projectId: string;
    feature: string;
    repository: string;
    branch: string;
    createBranch?: boolean;
  }): Promise<RepositoryWorkspaceState>;
  checkout(
    input: RepositoryInput & { name: string; remote: boolean },
  ): Promise<RepositoryWorkspaceState>;
  fetch(
    input: RepositoryInput & { proxyUrl?: string; remoteBranch?: string; remote?: string },
    options?: { signal?: AbortSignal },
  ): Promise<RepositoryBranchList>;
  push(
    input: RepositoryInput & {
      branch: string;
      remote?: string;
      destination?: string;
      proxyUrl?: string;
      /** 强制推送时预期的远端提交，空字符串要求远端分支不存在。Expected remote commit for Force Push, or "" if the branch must not exist. */
      forceWithLease?: string;
    },
  ): Promise<RepositoryBranchList>;
  createBranch(
    input: RepositoryInput & { name: string; startPoint: string },
  ): Promise<RepositoryBranchList>;
  deleteBranch(
    input: RepositoryInput & { name: string; expectedWorktreePaths?: string[] },
  ): Promise<RepositoryBranchList>;
  merge(
    input: RepositoryInput & {
      target: string;
      source: string;
      fastForward: RepositoryFastForward;
      message?: string;
    },
  ): Promise<RepositoryBranchUpdate>;
  rebase(
    input: RepositoryInput & { target: string; upstream: string },
  ): Promise<RepositoryBranchUpdate>;
  cherryPick(
    input: RepositoryInput & { target: string; commits: string[] },
  ): Promise<RepositoryBranchUpdate>;
  /** 把主工作副本切回默认分支。Switches the root checkout back to its default branch. */
  restoreDefaultBranch(input: {
    projectId: string;
    repository: string;
  }): Promise<RepositoryWorkspaceState>;
  /**
   * 快照和分支操作返回首页。继续查询时，skip 加上本页 local 和 remote 的数量，直到 hasMore 为 false。
   * Snapshots and branch operations return the first page. Advance skip by local.length + remote.length
   * until hasMore is false. With remoteOnly, skip counts only remote branches.
   */
  branches(
    input: RepositoryInput & {
      fresh?: boolean;
      skip?: number;
      /** 每页默认 64 条，最多 100 条。Defaults to 64 branches per page, at most 100. */
      limit?: number;
      remoteOnly?: boolean;
      /** 默认按名称匹配子串，忽略大小写。Case-insensitive name substring by default. */
      query?: string;
      /** 精确匹配完整分支名，区分大小写。Match a complete, case-sensitive branch name. */
      exact?: boolean;
      /** 子串搜索包含提交标题。Include commit subjects in substring searches. */
      searchSubjects?: boolean;
    },
  ): Promise<RepositoryBranchList>;
  log(
    input: RepositoryInput &
      RepositoryLogFilter & { ref: string; skip?: number; limit?: number; fresh?: boolean },
  ): Promise<RepositoryLog>;
  references(
    input: RepositoryInput & { fresh?: boolean },
  ): Promise<{ remotes: string[]; tags: string[] }>;
  editReference(input: RepositoryInput & { edit: RepositoryRefEdit }): Promise<void>;
  editHistory(
    input: RepositoryInput & { edit: RepositoryHistoryEdit },
  ): Promise<RepositoryBranchUpdate>;
  blame(input: RepositoryInput & { ref: string; path: string }): Promise<string>;
  lineDiff(
    input: RepositoryInput & { branch: string; path: string; fresh?: boolean; unstage?: boolean },
  ): Promise<RepositoryLineDiff>;
  stageLines(
    input: RepositoryInput & {
      branch: string;
      path: string;
      version: string;
      lines: number[];
      unstage?: boolean;
    },
  ): Promise<void>;
  discardChange(
    input: RepositoryInput & { branch: string; path: string; status: RepositoryChangeStatus },
  ): Promise<void>;
  commit(input: RepositoryInput & { commit: string }): Promise<RepositoryCommitDetail>;
  commitDiff(
    input: RepositoryInput & { commit: string; path: string; oldPath?: string },
  ): Promise<RepositoryFileDiff>;
  compare(
    input: RepositoryInput & { left: string; right: string; fresh?: boolean },
  ): Promise<RepositoryCompare>;
  /** 读取引用中的一层目录；省略 `path` 时读取根目录。Reads one directory level at a ref, defaulting to the root. */
  tree(input: RepositoryInput & { ref: string; path?: string }): Promise<RepositoryTree>;
  /** 检出该分支的目录中的未提交改动；未检出时为空。Uncommitted changes where the branch is checked out; empty otherwise. */
  changes(input: {
    projectId: string;
    repository: string;
    branch: string;
  }): Promise<RepositoryChange[]>;
  setChangesStaged(
    input: RepositoryInput & {
      branch: string;
      path?: string;
      staged: boolean;
      directory?: boolean;
    },
  ): Promise<RepositoryChange[]>;
  commitChanges(input: RepositoryInput & { branch: string; message: string }): Promise<void>;
  /** 留空消息时，Amend 沿用上一条提交消息。An empty message keeps the previous message when amending. */
  commitChangesWithOptions(
    input: RepositoryInput & {
      branch: string;
      message: string;
      amend?: boolean;
      noVerify?: boolean;
    },
  ): Promise<void>;
  listCommitMessageModels(): Promise<RepositoryCommitMessageModel[]>;
  generateCommitMessage(
    input: RepositoryInput & { branch: string; modelProviderId: string; instructions?: string },
  ): Promise<string>;
  blob(input: RepositoryInput & { ref: string; path: string }): Promise<RepositoryBlob>;
}
