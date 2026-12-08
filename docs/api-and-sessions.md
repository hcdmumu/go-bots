# HTTP API 与会话机制

## 会话策略：独立上下文 vs 绑定特定会话

每个 Bot 通过 `sessionPolicy` 控制对话如何映射到底层 Harness 会话：

1. **独立会话上下文（`mode: "isolated"`，默认）**
   - 每个新的飞书话题（以 `chatId:rootId` 标识）或新私聊线程，都会在 `boundProject || botDir` 下开启一个全新的原生 Harness 会话。
   - 同一飞书线程内的后续回复会自动定位到该会话并续跑，保持上下文连贯。
2. **绑定特定会话（`mode: "bound"`）**
   - 为整个 Bot 指定一个既有原生会话：`{ harness, sessionId, directory, command?, home? }`。
   - 发往该 Bot 的所有飞书消息都会串行进入该指定会话，在原目录续跑，并在 `Chats` 页面归集到同一条「绑定会话」记录下。
   - 保存前可在面板点击「校验会话」（调用 `POST /api/harnesses/validate-session`）确认该原生会话存在且目录一致。
3. **群级会话覆盖（`chatOverrides`）**
   - 可选的高级配置：在 `bot.json` 的 `sessionPolicy.chatOverrides[chatId]` 中为某个特定飞书群指定绑定会话，其余群保持默认策略。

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
- `DELETE /api/sessions/:sessionId[?deleteNative=true]` — 删除指定会话记录及其轮次（运行中会先中止）；带上 `deleteNative=true` 时会一并安全删除对应的本机原生 Harness 会话文件（Antigravity / Codex / Claude Code / DSH）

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
