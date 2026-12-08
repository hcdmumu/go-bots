# Bot 工作区与 Soul / Memory 约定

参考 Orca Bots 的文件夹设计，每一个本地 Bot 都在 `~/.go-bots/bots/<slug>/` 下拥有自包含的目录结构。

## 目录结构

```text
~/.go-bots/bots/<bot-slug>/
├── bot.json          # [自动管理] Bot 完整配置（不含敏感密钥）
├── AGENTS.md         # [自动管理] 通用 Agent 指令入口，指向 SOUL / MEMORY 与 go-bots 文档
├── CLAUDE.md         # [自动管理] 固定内容为 "@AGENTS.md"，兼容 Claude Code 自动加载
├── SOUL.md           # [可编辑] Bot 的角色定位、工作方式与行为边界
├── MEMORY.md         # [可编辑] 长期记忆索引（每条事实一行，附日期）
└── memory/           # [可编辑] 按主题拆分的详细记忆目录
    └── <topic>.md
```

## 各文件职责与读写规则

### 1. `SOUL.md`（人格与边界）
- 定义 Bot 是谁、负责哪类任务、语言风格以及禁止事项（Boundaries / Never）。
- 人类可以在 Web 面板的 `Files` 标签页或任意编辑器中修改。
- **对 Bot 的约定**：除非 Owner 明确要求修改你的人格/规则，否则不要自行改写 `SOUL.md`。

### 2. `MEMORY.md` 与 `memory/<topic>.md`（长期记忆）
- `MEMORY.md` 保持精简，每条事实一行，带 ISO 日期前缀（如 `- 2026-12-08: 用户偏好简洁中文回复`），最新条目写在最前面。
- 较长的项目背景、架构笔记、规范清单放入 `memory/<topic>.md`，并在 `MEMORY.md` 中留一行索引。
- **安全红线**：绝对不要将 API Key、密码、飞书 App Secret、Cookie 或内部 Token 写入任何记忆文件。

### 3. `AGENTS.md` / `CLAUDE.md` / `bot.json`（托管只读文件）
- 每当通过面板或 API 修改 Bot 设置时，`go-bots` 会自动重新生成 `bot.json`、`AGENTS.md` 和 `CLAUDE.md`。
- 在 Web 面板的 `Files` 视图中，这三个文件带有锁图标并处于只读状态。
- 每次执行 Harness 轮次时，`go-bots` 还会主动读取最新的 `SOUL.md`、`MEMORY.md` 与 `memory/` 文件清单，作为系统提示词注入给 Harness——即使该 Bot 绑定了其他 `boundProject` 目录或绑定了外部原生会话，Bot 依然能准确感知自己的人格、记忆和 `docs/` 位置。

## 独立 Bot vs 绑定项目目录（Bound Project）

- **未设置 `boundProject`（Standalone）**：Harness 的工作目录（`cwd`）就是 `~/.go-bots/bots/<slug>/`。
- **设置了 `boundProject`**：Harness 的工作目录切换为指定的绝对路径（例如你的代码仓库），但系统提示词中仍会给出你的 `~/.go-bots/bots/<slug>/` 绝对路径，方便读写记忆文件。
