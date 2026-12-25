// 在加载生产主进程之前设置 userData（单实例锁按 userData 区分）。
// Sets userData before the production main process loads (the single-instance lock is keyed by userData).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { app } from "electron";

export type IntegrationConfig = {
  phase:
    | "first"
    | "isolation"
    | "restart"
    | "performance"
    | "long-code"
    | "documents"
    | "documents-peer"
    | "frame-visibility"
    | "iframe-editors"
    | "themes"
    | "marketplace"
    | "workspace-menu"
    | "local-skills"
    | "server-extension"
    | "server-restart";
  userData: string;
  fixtures: string;
  projectDirectory: string;
  remoteProfile: { id: string; name: string; baseUrl: string };
  testServiceUrl: string;
  hostUrl: string;
  /** 性能测试阶段的输入，路径相对 Project 目录；其他阶段为 null。Performance inputs relative to the Project; null in other phases. */
  performance: {
    markdown: { path: string; kind: string; kib: number }[];
    code: string;
    cold: number | null;
    sources: string[];
    mixed: string[];
  } | null;
  /** 性能测试结果写入的文件。The file the performance results are written to. */
  results: string;
  serverExtension: {
    id: string;
    name: string;
    displayName: string;
    versionV1: string;
    versionV2: string;
    releaseHashV1: string;
    releaseHashV2: string;
  };
  serverOrigin: { serverId: string; userId: string };
  firstToken: string;
  secondToken: string;
  agentId: string;
  agentName: string;
  /** 启用 summary 的 Agent。The Agent with summary enabled. */
  summaryAgentId: string;
  projectId: string;
};

export const config = JSON.parse(
  readFileSync(resolve(".scratch/extension-tests/config.json"), "utf8"),
) as IntegrationConfig;

if (config.phase === "documents" && process.argv.includes("--document-peer")) {
  config.phase = "documents-peer";
  config.userData = resolve(".scratch/extension-tests/peer-user-data");
}
app.setPath("userData", config.userData);
