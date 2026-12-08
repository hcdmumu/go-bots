# HTTP API 与会话机制

## 会话策略与三级优先级：群绑定 ＞ Bot 绑定 ＞ 新建独立会话

群特定会话绑定与 Bot 级会话绑定**可以同时开启**，消息到达时严格按以下优先级匹配：

1. **飞书群特定会话绑定（`sessionPolicy.chatOverrides[chatId]`，最高优先级）**
   - 命中目标飞书群的绑定配置时，优先续跑该群绑定的原生会话，覆盖 Bot 级默认绑定；
   - 同一 Bot 下的其他群和私聊不受影响，继续按第 2、3 级策略执行。
2. **Bot 默认绑定特定会话（`sessionPolicy.mode === "bound"`，次优先级）**
   - 未命中群绑定时，若 Bot 开启了默认会话绑定，所有发往该 Bot 的消息串行续跑该指定原生会话。
   - 绑定支持可选的「会话名称（`name`）」方便记忆；保存前点击「校验会话」（调用 `POST /api/harnesses/validate-session`）可确认目标原生会话存在且目录一致，并对 Antigravity 自动回填原生标题。
3. **新建独立会话上下文（`sessionPolicy.mode === "isolated"`，兜底默认）**
   - 既未命中群绑定、也未开启 Bot 绑定时，每个新的飞书话题（`chatId:rootId`）或私聊线程都会在 `boundProject || botDir` 下自动新建独立原生会话，同线程后续回复自动续跑该会话。

> **工作目录（`directory`）如何确定？**
> - **新建独立会话**：使用 `Bound project`（留空则用 Bot 自身工作区目录 `botDir`）。
> - **绑定已有原生会话**：无需手动填写目录，系统在校验、保存与运行时会自动根据 `Session ID` 从本机原生会话元数据（Antigravity `conversation_summaries.db`、Codex / Claude Code / DSH 原生会话日志）反查其真实工作目录与标题并作为执行 `cwd`；仅在本地无元数据时回退 `Bound project || botDir`。

## 本地 HTTP API 参考

服务默认监听 `http://127.0.0.1:47900`（仅本机回环地址）。

### 元信息与文档
- `GET /api/meta` — 返回数据目录、docs 路径、可用 Harness 列表、`lark-cli` 状态及飞书引导配置
- `GET /api/docs` — 列出 `docs/*.md`
- `GET /api/docs/:name` — 读取指定文档 Markdown 内容
- `GET /api/events` — Server-Sent Events（SSE）实时事件流（`bots_changed` / `connectors_changed` / `session_updated` / `log`）

### Bot 管理
- `GET /api/bots` — 列出所有 Bot 摘要（含会话计数、记忆文件数、范围重叠告警）
- `POST /api/bots` — 创建新 Bot（默认 `permissionMode: "full-access"`）
- `GET /api/bots/:id` — 获取单个 Bot 摘要
- `PATCH /api/bots/:id` — 更新 Bot 设置（即时热生效并同步重写 `bot.json` / `AGENTS.md`）
- `DELETE /api/bots/:id` — 删除 Bot 目录及关联会话记录

### Bot 文件管理
- `GET /api/bots/:id/files` — 列出 Bot 目录树
- `GET /api/bots/:id/file?path=SOUL.md` — 读取文件内容与只读标记
- `PUT /api/bots/:id/file` — 写入或新建非托管文件（如 `SOUL.md`、`MEMORY.md`、`memory/topic.md`）
- `DELETE /api/bots/:id/file?path=memory/topic.md` — 删除非核心主题文件

### 会话与执行控制
- `GET /api/bots/:id/sessions?search=&status=&page=1&pageSize=20` — 分页查询某 Bot 下的会话（返回 `sessions`、`total`、`page`、`pageSize`、`totalPages`）
- `GET /api/sessions/:sessionId` — 获取会话详情、飞书对话轮次与原生 Harness Transcript 预览
- `POST /api/sessions/:sessionId/stop` — 立即中止正在运行的会话轮次
- `DELETE /api/sessions/:sessionId[?deleteNative=true]` — 删除指定非绑定会话记录及其轮次（运行中会先中止；绑定会话禁止删除）；带上 `deleteNative=true` 时会一并安全删除对应的本机原生 Harness 会话文件（Antigravity / Codex / Claude Code / DSH）

### Harness 探测与校验
- `POST /api/harnesses/models` — 探测指定 Harness 的可用模型与思考强度
- `POST /api/harnesses/validate-session` — 校验待绑定的原生会话是否存在且目录匹配

### 飞书连接器管理
- `GET /api/connectors` — 列出已接入的飞书机器人及实时长连接状态
- `POST /api/connectors/managed` — 通过 App ID + App Secret 一键初始化托管飞书连接器
- `POST /api/connectors/import` — 导入本机已有的 `lark-cli` 包装脚本
- `PATCH /api/connectors/:id/owner` — 设置或清除连接器级默认 Owner（`{ openId, name }`）
- `DELETE /api/connectors/:id` — 移除飞书连接器
- `GET /api/connectors/:id/chats` — 拉取已加入的飞书群列表
- `GET /api/connectors/:id/chats/:chatId/members` — 拉取指定群成员（姓名 + `open_id`）
- `POST /api/connectors/:id/setup-listen/start` — 开启 5 分钟临时长连接（用于飞书后台保存事件配置）
- `POST /api/connectors/:id/setup-listen/stop` — 停止临时长连接并恢复正常监听池

### 全局日志（自动保留 7 天）
- `GET /api/logs?level=&botId=&connectorId=&search=&limit=` — 查询全局运行日志（系统会在启动及运行期自动清理超过 7 天的历史日志）
- `DELETE /api/logs` — 手动清空当前日志
