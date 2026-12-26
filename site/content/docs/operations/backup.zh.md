---
title: "数据目录、备份与升级"
description: "备份数据库与密钥，并单独管理项目工作目录。"
weight: 40
lastmod: 2026-12-26
translationKey: docs/operations/backup
---

备份需要同时保留 AGW 的配置和记录、加密密钥，以及项目文件。只复制安装目录，或只保存代码仓库，都可能遗漏恢复服务所需的数据。

开始前，确认实际数据库、数据目录和各 Project 工作目录的位置；下面的默认路径仅用于帮助定位，以运行中的配置为准。

## 数据范围

`AgwDataDir` 在 macOS 上默认是 `~/Library/Application Support/Agw`，Linux 上是 `~/.local/share/agw`，Windows 上是 `%LOCALAPPDATA%\Agw`，Docker 使用 `/data`。路径支持 `~`，其他相对路径相对进程工作目录解析。默认的 SQLite 数据库文件是 `<AgwDataDir>/database/agw.db`，Docker 中为 `/data/database/agw.db`。

需要一起保存：

- 数据库，包括 `setting`、`api_token`、会话、执行记录、Events、Notifications 与扩展业务表。
- 数据目录中的 `keys/`、`skills/` 和 `acp-agents/`（如有安装），以及 `Extensions:Directory` 中的 Server 扩展目录。
- 部署配置及其秘密引用，实际秘密通过安全存储备份。
- 各 Project 主目录与附加目录中的业务文件，使用独立文件备份策略。

日志目录独立于数据目录；日志和临时文件不属于认证恢复必需数据。丢失 Data Protection 密钥可能使已保护凭据无法读取。

## 先列出备份清单

记录数据库位置、`AgwDataDir` 的实际值、各 Project 的目录及当前程序版本。项目使用文件型 Memory 时，还要包含主目录下的隐藏目录 `.agw/memory/`；数据库型 Memory 随数据库保存。表单默认的主目录 `~/.agw/<项目文件夹名>` 和 Server 默认的 `~/.agw/projects/{projectId:N}` 都位于运行 Server 的账号的主目录下，不在 `AgwDataDir` 中；Docker 中也不在 `/data` 卷内，需要另外挂载并备份。

备份数据库和文件前，先等待任务结束或中断任务，避免备份期间仍有写入。SQLite 需要先停止 Server，再复制整个 `database/` 目录：其中的 `agw.db-wal` 也包含数据，只复制 `agw.db` 可能丢失最近的内容。PostgreSQL 使用自己的备份工具。数据目录和项目目录可能在不同位置，应逐项核对，不能假定它们都在 `/data` 内。

## 备份示例

Linux 上的单机 SQLite 部署，停止 Server 后打包默认数据目录：

```bash
tar -czf "agw-$(date +%Y%m%d).tar.gz" -C "$HOME/.local/share" agw
```

Docker 数据卷：

```bash
docker stop agw
docker run --rm -v agw-data:/data -v "$PWD":/backup alpine \
  tar -czf "/backup/agw-$(date +%Y%m%d).tar.gz" -C /data .
docker start agw
```

PostgreSQL 部署同时备份数据库与共享数据目录：

```bash
pg_dump --format=custom --file=agw.dump "$AGW_DATABASE_URL"
```

备份文件包含加密密钥与对话记录，应加密保存，并限制访问权限。项目目录需要另外备份。

## 升级顺序

1. 阅读目标 Release 说明，记录当前镜像或安装包版本。
2. 停止全部旧版 Standalone、Control Plane 和 Data Plane 进程，取得一致性备份：SQLite 简单部署可在停止后复制文件；PostgreSQL 使用数据库自身的备份机制。
3. 更新 Server 与客户端，保留数据、Data Protection 密钥和目录挂载。确认数据库账号有修改表结构的权限，启动 Standalone 或一个 Control Plane。启动时会自动执行 SQLite 或 PostgreSQL 尚未应用的迁移，并更新系统数据。小红书 Agentflow 等示例只在首次 Setup 时创建。
4. 等待服务就绪后，再启动其他副本和 Data Plane。如果迁移失败，或者正在进行的执行记录无法解密或验证，需要修正问题后重新启动。
5. 验证初始化状态、登录、Project 文件和一个小任务；分离部署还需验证 worker 与 Job。

AGW 在 1.0 前的升级可能包含 schema 变更。回滚时需要使用彼此兼容的程序版本、数据库备份和密钥备份。

## 恢复验证

优先在隔离环境验证备份能恢复，确认凭据可解密、文件路径可见。更改数据或日志根目录需要重启并自行迁移文件，不会自动搬运已有数据。

## 实现与参考

- [Backup and data paths](https://github.com/zxyao145/agw/blob/main/docs/4.Deployment.md)
