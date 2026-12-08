# go-bots

轻量、本地运行的 **多 Bot 工作区与飞书桥接平台**（参考 Orca Bots 体验设计）。

相比 `go-superagent`，`go-bots` 彻底移除了主 Agent 评估、工单/Ticket 与 GitHub 流程，回到最直接的链路：**飞书消息 → Bot 接收范围校验 → Harness 会话执行 → 原线程回复**。

## 核心能力

- **无限本地 Bot**：每个 Bot 拥有独立文件夹 `~/.go-bots/bots/<slug>/`，内含 `bot.json`、`SOUL.md`、`MEMORY.md`、`memory/`、`AGENTS.md`、`CLAUDE.md`。
- **多 Harness + 模型与思考强度**：支持 `Antigravity`、`Codex`、`Claude Code`、`DSH`，支持一键探测模型与思考强度（Reasoning / Effort）。
- **权限默认最大（Danger）且可调**：默认 `full-access`（跳过沙箱与交互确认），也支持按 Bot 降级为 `workspace-write` 或 `read-only`。
- **独立会话与特定会话绑定**：默认每个飞书新线程开启独立会话上下文；也可将 Bot 绑定到指定的已有原生会话。
- **飞书机器人连接器池 + 极简向导**：一个飞书机器人可绑定到多个本地 Bot，内置一键复制权限 JSON、免脚本初始化、内置临时长连接按钮与群/成员可视化勾选。
- **使用范围控制（Who can ask）**：默认仅自己（`Only you`），支持白名单或范围全员，并自动检测共享飞书机器人时的范围重叠。
- **会话查看（Chats）**：统一查看每个 Bot 下的所有会话、飞书轮次、原生工具调用 Transcript、停止运行任务与复制续跑命令。

## 快速启动

要求：Node.js `>= 22.19`、`pnpm 11+`，连接飞书需安装 `@larksuite/cli`（`npm install -g @larksuite/cli`）。

```bash
pnpm install
pnpm build
pnpm start
```

启动后在浏览器打开终端打印的地址（默认 `http://127.0.0.1:47900`，可用 `--port` 或 `GO_BOTS_PORT` 自定义，数据目录默认 `~/.go-bots`，可用 `--data-dir` 或 `GO_BOTS_DATA_DIR` 自定义）。

## 文档导航

完整文档见 [`docs/README.md`](docs/README.md)（同时供 Bot 自身阅读以了解自身能力与配置）：

- [系统架构与消息流](docs/architecture.md)
- [Bot 工作区与 Soul / Memory 约定](docs/bot-workspace.md)
- [飞书机器人极简接入与权限范围](docs/feishu-setup.md)
- [Harness、模型与权限映射](docs/harnesses-and-permissions.md)
- [HTTP API 与会话机制](docs/api-and-sessions.md)
