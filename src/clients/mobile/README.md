# Agw Mobile

Agw Mobile 是基于 Expo SDK 57、Expo Router 和 React Native 的 iOS/Android 客户端。应用根目录就是本目录，并已加入 `src` 的 pnpm Workspace 与 Turborepo。

## 开发

在 `src/` 运行：

```bash
pnpm install
pnpm dev:mobile
pnpm android:mobile
pnpm ios:mobile
pnpm --filter @agw/mobile typecheck
pnpm --filter @agw/mobile test
pnpm --filter @agw/mobile build
```

`android/` 和 `ios/` 由 Expo Continuous Native Generation 生成并被 Git 忽略。需要检查原生配置时运行：

```bash
pnpm --filter @agw/mobile native:generate -- --clean
```

## 连接 Agw Server

在 Agw Web 的 Settings 中创建独立 API Token，并复制 Base64URL Mobile 配置。Mobile Settings 支持导入该 v2 配置，也支持手工输入 Profile 名称、根 Server URL 和 token。

- Profile 元数据保存在 AsyncStorage。
- token 按 Profile 分别保存在 Expo SecureStore。
- 仅读取当前 Server Profiles；旧 `agw.localConfig` 不读取、不迁移、不删除。旧用户需重新添加服务器或手动导入配置。
- HTTP 连接必须确认明文传输风险；公网使用仍建议 HTTPS。
- 删除 Mobile Profile 不会撤销服务端 token，撤销操作需在 Agw Web 完成。
- Chat、Files 与 History 切换时保留当前 Workspace、会话和执行状态。
- 在 History 先选择项目，再打开会话。运行数量来自 Server 的项目查询。待处理标记只涵盖本机已订阅并同步的审批和问答。
- 切换会话或项目时，原会话继续执行。普通消息排入本机队列，支持 Steer 的目标可以立即接收追加指令。主动停止执行会清空该会话的本机队列和未送达的 Steer。应用进程结束后不会恢复未发消息。
- Files 支持按文件名和内容搜索。点击源码或 Diff 行添加批注，点击已有批注编辑。批注只随所在会话的消息发送。
- 应用在前台显示任务提醒。后台收到事件且有通知权限时显示本地通知。应用暂停或退出后没有远程推送。
- 执行连接由 `@agw/chat-runtime` 使用官方 SignalR Client 自动重连。Distributed 按 cursor 重新订阅；InProcess 通过 Hub 查询原执行是否仍在运行并保留停止能力，不重放断线期间的输出。查询失败保留重试入口，不能直接视为执行结束。

Chat 可从图库选择 JPEG、PNG、GIF 或 WebP 图片；每条消息最多 5 张、单张最多 5 MB、总计最多 10 MB，与服务端校验一致。

## 跨会话集成测试

在仓库根目录构建 `dotnet build src/server/Agw.Standalone.Host` 后，在 `src/` 运行以下命令。也可在命令末尾传入已构建的 `agw-server.dll` 绝对路径。

```bash
pnpm --filter @agw/chat-native test:continuity --components
pnpm --filter @agw/chat-native test:continuity --components --distributed
```

两条命令都使用隔离的本地 Host。第一条使用 SQLite，第二条需要本机提供 PostgreSQL 的 `initdb` 和 `pg_ctl`，通过独立的 Unix socket 运行临时数据库。`--components` 会在 iOS 和 Android 的 Jest Expo 环境中调用真实 HTTP 和 SignalR 接口。

## 共享代码边界

Mobile 通过 `@agw/chat-native` 复用 Chat、Composer、Context History 和 Workspace 状态；该包封装 `@agw/chat-core` 与 `@agw/chat-runtime`，Mobile 不直接导入这两个包。其他共享依赖包括 `@agw/api`、`@agw/execution-core` 和 `@agw/projects-core`。不维护独立 OpenAPI 副本或 Metro 源码别名，也不导入 Web UI。
