# go-bots 文档中心（供人类与 Bot 自读）

欢迎阅读 `go-bots` 文档。每个由 `go-bots` 管理的 Bot 在其自动生成的 `AGENTS.md` 和系统指令中都会被告知本目录路径，因此当你（无论是人类开发者还是正在运行的 Bot）需要了解 **“我有哪些能力、我的文件在哪、我怎么维护记忆、飞书消息是如何路由到我的、我有哪些权限与 API”** 时，请从这里开始查阅。

## 文档索引

| 文档 | 适用场景 / 回答的问题 |
| --- | --- |
| [architecture.md](architecture.md) | 整体架构、与 `go-superagent` 的区别、消息如何从飞书到达 Bot、多 Bot 共享飞书连接器的分流与并发队列 |
| [bot-workspace.md](bot-workspace.md) | Bot 文件夹结构（`SOUL.md`、`MEMORY.md`、`memory/*.md`、`AGENTS.md`、`CLAUDE.md`、`bot.json`）及 Bot 自主更新记忆的规范 |
| [feishu-setup.md](feishu-setup.md) | 飞书机器人极简接入流程、必需权限清单与批量导入 JSON、临时长连接机制、接收范围（群/私聊）与 `Who can ask` 白名单规则 |
| [harnesses-and-permissions.md](harnesses-and-permissions.md) | `Antigravity`、`Codex`、`Claude Code`、`DSH` 的运行方式、模型/思考强度配置、三档权限（默认 `full-access`）精确映射 |
| [api-and-sessions.md](api-and-sessions.md) | 独立会话 vs 绑定特定会话、原生会话校验与预览、本地 HTTP API 与 SSE 实时事件参考 |

## 给 Bot 自己的快速速查（TL;DR）

1. **你是谁**：查看你工作目录下的 `SOUL.md` 和 `AGENTS.md`。
2. **你的记忆在哪**：索引写在 `MEMORY.md`（每条事实一行，附日期，最新在最前），详细主题笔记放在 `memory/<topic>.md`。**严禁**将任何密钥、Token、App Secret 写入记忆文件。
3. **哪些文件不能直接改**：`AGENTS.md`、`CLAUDE.md`、`bot.json` 由 `go-bots` 自动同步管理，改配置请通过 Web 面板或本地 HTTP API（`PATCH /api/bots/:id`）。
4. **你的默认权限**：默认 `full-access`（最大权限），实际生效档位见你的 `AGENTS.md` / `bot.json`。
5. **你的回复去向**：你的最终 Markdown 输出会由 `go-bots` 自动回复到触发本次对话的飞书原消息线程中，并在执行期间自动挂上 `Typing` 表情、完成后标记 `DONE`。
