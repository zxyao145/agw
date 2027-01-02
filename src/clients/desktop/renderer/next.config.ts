import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codeInspectorPlugin } from "code-inspector-plugin";
import type { NextConfig } from "next";

const rendererRoot = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(rendererRoot, "..", "..", "..");

const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true,
  transpilePackages: [
    "@agw/agents",
    "@agw/api",
    "@agw/chat",
    "@agw/code-view",
    "@agw/components",
    "@agw/integrations",
    "@agw/jobs",
    "@agw/observability",
    "@agw/projects",
    "@agw/providers",
    "@agw/server-extensions",
    "@agw/skills",
  ],
  turbopack: {
    root: workspaceRoot,
  },
  webpack(config, { dev, isServer }) {
    // Desktop 使用 Tiptap，构建时排除 Web 的 Markdown 渲染器及其 KaTeX 版本。
    // Desktop uses Tiptap, so exclude the Web Markdown renderer and its version of KaTeX.
    config.resolve.conditionNames = ["agw-desktop", ...(config.resolve.conditionNames ?? ["..."])];
    if (dev && !isServer) {
      // Monaco 样式单独按需加载，避免组件热更新移除编辑器样式。
      // Load Monaco styles separately so component hot updates keep the editor stylesheet.
      config.optimization.splitChunks = {
        cacheGroups: {
          default: false,
          defaultVendors: false,
          monacoStyles: {
            type: "css/mini-extract",
            test: /[\\/]monaco-editor[\\/]/,
            chunks: "async",
            name: "monaco-editor-styles",
            enforce: true,
          },
        },
      };
    }
    if (dev) {
      config.plugins.push(
        codeInspectorPlugin({
          bundler: "webpack",
          lang: "zh",
        }),
      );
    }

    return config;
  },
};

export default nextConfig;
