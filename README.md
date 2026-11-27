# Hermes 会话迁移

DSH ↔ Nous Research [Hermes Agent](https://github.com/NousResearch/hermes-agent) 的会话复制插件。使用 DSH 自带的命令菜单和工具卡片，无需前端构建；不调用 LLM。

## 安装

在 DSH 的 **插件 / Plugins → 添加插件 / Add plugin** 中，选择这个目录。bundle 名为 `@local/dsh-hermes-transfer`，插件行 ID 为 `local-hermes-transfer`。零 npm 依赖、无安装脚本。

目标环境：DSH `0.2.2-rc.5`（运行时会话格式 v4）；Hermes 必须支持 `hermes sessions import --from codex` 及 `hermes sessions export --format jsonl`。插件通过 DSH 的运行时会话/文件/子进程服务操作，不修改 DSH 安装目录，不直接改写 Hermes 数据库。manifest 和 Market 索引只声明已验证的这个 DSH 版本；其他版本需重新验证。

### GitHub 发布与 DSH Market

源码及版本下载：[h123456001/dsh-hermes-transfer](https://github.com/h123456001/dsh-hermes-transfer) · [Releases](https://github.com/h123456001/dsh-hermes-transfer/releases)。如手动安装，从 Release 下载源码 ZIP 并解压，然后在 **插件 → 添加插件** 中选择插件目录；也可直接通过下方自定义索引在 Discover 安装。

DSH `0.2.2-rc.5` 的 Market 是 **自定义插件索引 / Custom plugin indexes**，没有官方中央索引或上传审核接口。本仓库发布格式 1 的公开索引，供 Discover 安装：

```text
https://raw.githubusercontent.com/h123456001/dsh-hermes-transfer/main/market.json
```

在 **插件 → 实验性插件 → 自定义插件索引** 中启用功能，然后在 **Discover / 发现** 添加上述索引地址，选择 **Hermes 会话迁移 → 安装**。索引固定到完整 Git commit，包名保留 `@local/dsh-hermes-transfer` 以兼容原本的本地安装。这是自定义 Market 索引发布，不代表进入官方公共目录。包的 `private: true` 用于禁止误发 npm；GitHub 和 Market 的 Git 安装不依赖 npm 发布。

已从本地目录安装同一包的用户，继续使用该副本即可；改用 Market 版本前先在插件管理器移除本地 bundle，再安装 Market 版本，避免同时注册两份 `/hermes`。

## 使用

在任意 DSH 会话的输入框输入 `/hermes`，或从 `/` 命令菜单选中它。所有命令在当前 DSH 工作目录执行。`hermes` 必须位于 DSH 进程的 PATH；Hermes 自己的 `HERMES_HOME` 决定使用哪个配置/数据库。

| 命令 | 结果 |
| --- | --- |
| `/hermes help` | 显示中文帮助 |
| `/hermes list` | 显示最近 50 个 Hermes 会话；更早会话请在 Hermes 中查找完整 ID 后用 `from-hermes` 提取 |
| `/hermes to-hermes` | 复制当前 DSH 会话到 Hermes，返回 `hermes --resume <ID>` |
| `/hermes to-hermes <DSH ID>` | 直接输入命令可复制指定 DSH 会话；Agent 工具仅允许原始工作目录相同的会话 |
| `/hermes from-hermes <Hermes ID>` | 按完整 ID 或唯一前缀提取一个 Hermes 会话，创建 DSH 副本 |
| `/hermes import-file "E:\\exports\\hermes history.jsonl"` | 导入已有 UTF-8 Hermes 导出文件；多会话文件会依次创建全部副本 |
| `/hermes export-file "E:\\exports\\dsh-session.jsonl"` | 将当前 DSH 会话导出为 Hermes 可导入的 Codex rollout |

导入完成后，在左侧会话列表选择标题以 `[Hermes]` 开头的冷会话，打开后再继续聊天；导入本身不会恢复 Agent 或发送 prompt。列表没有更新时刷新当前 DSH 页面。

如果 Hermes 与 DSH 不在同一台机器，先使用文件中转：

```sh
# Hermes → DSH：在 Hermes 机器上执行，再把文件拷到 DSH 工作区
hermes sessions export hermes-session.jsonl --session-id <Hermes ID> --format jsonl
```

随后在 DSH 中执行 `/hermes import-file <路径>`。

反向先执行 `/hermes export-file <目标路径>`，复制文件到 Hermes 机器，然后执行：

```sh
hermes sessions import --from codex dsh-session.jsonl
```

目标目录应已存在；导出文件必须不存在，避免覆盖用户数据。导出文件遵循 DSH 当前文件策略；工作区外的 Agent 读取被拒绝，Agent 导出文件也只能写在当前工作区，工作区外路径请由用户直接执行命令。Agent 通过 `session_id` 导出时只能选择与当前会话原始工作目录相同的 DSH 会话；用户直接输入 `/hermes to-hermes <DSH ID>` 可明确选择其他 DSH 会话。Agent 查看 Hermes 会话列表、从 Hermes 导入或导入文件时会先请求 DSH approval，用户直接输入 `/hermes` 命令表示明确发起该操作。插件读入/导出文件上限为 32 MiB；一个文件最多包含 100 个 session、累计 20000 个文本轮次；每个 Hermes session 最多 20000 条存储消息；Hermes session id、model、title 分别限制为 256、256、4096 个字符，超限会在创建 DSH 副本前拒绝。每条 Hermes CLI 命令最多执行 120 秒。

## Agent 工具

`hermes_sessions` 与 `/hermes` 共用同一组 Host 操作。

```json
{"action":"to-hermes"}
{"action":"from-hermes","session_id":"20261127_120000_abcd12"}
{"action":"import-file","path":"hermes-session.jsonl"}
{"action":"export-file","path":"dsh-session.jsonl"}
```

其余 action 为 `help`、`list`。`to-hermes` / `export-file` 可传可选 `session_id`（缺省为当前 DSH 会话）。Agent 发起会读取会话列表、导入会话/文件、向 Hermes 创建副本或写出导出文件时会请求 DSH approval；直接输入 `/hermes` 命令表示用户明确发起该操作。

## 数据范围与恢复

- 迁移用户/助手文本；工具调用保存为 `[ran tool: name]`，不会重新执行。
- 跳过 DSH 非用户来源的注入上下文、system/developer 消息、思维链和工具结果。使用原始追加的可见对话，跳过压缩产生的替换副本。
- 跳过 Hermes 导出中的 `active: false/0`、`compacted: true/1` 历史行和 `_compressed_summary: true` 模型压缩摘要，避免已回退、已归档或模型生成的上下文重新进入活跃上下文。压缩会话仅导入所导出的该段；不自动展开整个 parent lineage。
- 图片/文件只保留占位文本，不复制二进制。插件保留普通文本、路径、代码片段及其首尾空白；连续同角色消息会用空行合并。Hermes 官方 Codex importer 会自行规范化首尾空白，所以经过该 importer 的完整往返不保证逐字符相同。
- 环境 wrapper 采用与 Hermes 官方 importer 相同的消息起点启发式（例如 `<system-reminder>`）；以这些标签开头的真实用户文字也会被过滤，非起点的同名普通文字不会被移除。DSH 另按 `source.kind` 排除非用户来源消息。
- 新 DSH 副本使用当前工作区和 Agent preset，保留原始 Hermes 会话 ID（副本 ID 的可读前缀、消息 ID 与返回结果）及可用时间戳；不采用另一台机器的工作目录或工具/模型配置。
- 相同 Hermes ID、有效历史、标题、模型和目标目录产生稳定副本 ID。再次导入复用已有副本；上述数据发生变化时创建另一个副本。复用检查不会覆盖已有消息。
- Hermes 官方 Codex importer 决定导入后的标题和新 Hermes ID，可能将其标为来自 Codex CLI。插件不会冒充原始 Hermes ID。DSH → Hermes 再次执行会创建新副本；返回凭据缺失或超时，应先检查 Hermes 列表再重试。
- 迁移期间的 JSONL 临时文件位于当前工作区，命令结束后删除。清理失败会回显路径。导出文件、源会话和已导入副本均不会被删除。
- 批量导入先解析整个文件；存储中途出错时，错误会列出已完成的副本。取消不会撤销已完成导入。
- 关闭插件后仅移除 `/hermes` 和 `hermes_sessions`，已创建的会话仍是普通 DSH/Hermes 会话。

该插件用于把对话带到另一个 Agent 继续处理；不提供二进制附件迁移、工具执行重放或两边实时同步。

## 验证

```sh
node test/transfer.test.js
```

该命令使用内存假服务，覆盖格式解析、UTF-8/中文、显著空白、损坏输入、归档过滤、元数据长度上限、导出字节上限、工具内容处理、DSH 标准事件生成、重复导入、CLI 返回失败、审批拒绝/取消/异常、清理失败及命令/工具共享逻辑。它不等同于真实 CLI、磁盘或界面验收。

开发环境还提供以下独立检查（测试文件不随 npm 包发布）：

- `test/verify-dsh.cjs`：使用当前 DSH 的 `Session` / persistence validator 重放 4 组事件样例。
- `test/verify-persistence.cjs [Hermes导出JSONL] [新Codex输出路径]`：在插件工作区 `.verification` 下创建独立临时日志，用当前 DSH 原生会话及 JSONL backend 验证冷导入、backend 重启后读回、重复复用、本地构造的续聊记录、部分日志补齐、冲突不覆盖和独占写入，结束时清理测试日志。默认测 `zstd`；设 `DSH_VERIFY_COMPRESSION=none` 可测普通 JSONL。可选输入为已有 Hermes 导出，输出路径必须不存在；不连接 Hermes，不发模型请求。
- 上述两个 `.cjs` 检查必须用 DSH 的 `DSH_NODE_EXECUTABLE` 启动，并设置 `ELECTRON_RUN_AS_NODE=1`、保留 `DSH_INSTALL_DIR`。普通 Node 不能替代安装版 Electron 的原生依赖。
- `test/verify-hermes-parser.py <原rollout> <真实Hermes导出JSONL> <DSH再导出rollout>`：用已安装 Hermes 的 Python 和官方 `foreign_sessions.parse_codex_session` 只读比较可见文本，检查中文、emoji、路径、代码、工具名称及真实导出记录的模型调用数为 0。这一组样例检查不代表所有可能的 Hermes 历史都已覆盖。

真实 CLI 验证需单独设置指向测试目录的 `HERMES_HOME`，通过 `hermes sessions import --from codex` 和 `hermes sessions export --format jsonl` 检查成功凭据及持久化；隔离目录不等同于真实用户库。Windows 沙箱可能阻止启动器准备依赖或网关命名管道访问，此时不能将启动失败报成迁移成功。界面还须在当前 DSH 实例检查 `/` 菜单、帮助版本、导入会话列表和手动打开；源码与注册工具存在均不能替代这些检查。

接口依据：

- [Hermes 会话与官方导出说明](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/sessions.md)
- [Hermes 官方外部会话导入器](https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/foreign_sessions.py)

图标为此插件原创 SVG；没有可选详情预览图，插件管理器使用本文作为详情回退。
