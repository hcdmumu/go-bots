# 系统架构与消息流

## 设计目标与精简原则

`go-bots` 借鉴了 Orca Bots 的简洁体验，并针对本地研发/个人工作流做了彻底精简：

- **无主 Agent 评估、无工单状态机**：不再区分“主 Agent 研判”与“Worker 派工”，飞书消息通过规则准入后直接交给目标 Bot 的 Harness 会话执行并回帖。
- **文件即工作区**：每个 Bot 对应 `~/.go-bots/bots/<slug>/`，配置、人格（Soul）和记忆（Memory）全为可读可版本控制的本地文件。
- **一飞书 App 对多本地 Bot**：飞书长连接协议要求每个 `App ID` 只能有一个本地长连接消费者；`go-bots` 将飞书连接器抽成独立连接池，由池内单条长连接接收事件，再按各 Bot 的接收范围（群、私聊、用户白名单）并行分发。

## 端到端数据流

```mermaid
flowchart LR
  U[飞书用户 / 群聊] -->|im.message.receive_v1| P[FeishuReceiverPool\n每 App ID 1 条长连接]
  P --> E[BotRuntime 范围匹配\nactive + 群/DM + Who can ask]
  E -->|未命中或暂停| Drop[忽略]
  E -->|命中且去重通过| R{会话策略}
  R -->|isolated 默认| NewS[按飞书线程查找或新建独立会话]
  R -->|bound 绑定模式| BoundS[续跑指定原生 Session ID]
  NewS --> Q[单会话串行队列]
  BoundS --> Q
  Q --> H[HarnessRegistry\nAntigravity / Codex / Claude / DSH]
  H -->|读取 SOUL.md + MEMORY.md| W[Bot 目录或 Bound Project]
  H -->|Markdown 回复| Reply[回复飞书原线程 + Typing/DONE 表情]
  Q --> DB[(SQLite: sessions / turns / logs)]
  DB -->|HTTP + SSE| UI[Web 管理面板]
```

## 数据目录结构（默认 `~/.go-bots`）

| 路径 | 用途 |
| --- | --- |
| `~/.go-bots/bots/<slug>/` | 每个本地 Bot 的独立工作区文件夹 |
| `~/.go-bots/connectors.json` | 已接入的飞书连接器元数据（**不含** App Secret） |
| `~/.go-bots/feishu/<id>/` | 各托管飞书连接器隔离的 `lark-cli` 配置目录（权限 `0700`） |
| `~/.go-bots/bin/lark-bot-<id>` | 自动生成的 `lark-cli` 包装脚本（固定 `strict-mode: bot`） |
| `~/.go-bots/state/go-bots.sqlite` | 会话索引、对话轮次、消息幂等去重表、运行日志 |
| `~/.go-bots/state/locks/` | 跨进程飞书 App ID 独占文件锁 |

## 并发与幂等保证

1. **消息幂等**：表 `seen_messages(bot_id, feishu_message_id)` 保证同一条飞书消息对同一个 Bot 最多处理一次。
2. **会话串行、跨线程并行**：发往同一个会话（或同一个被绑定的原生 `sessionId`）的多条消息在内存队列中严格串行执行，避免同一底层会话并发写冲突；不同飞书线程的独立会话可以并行执行。
3. **服务重启恢复**：服务启动时自动将上次异常退出遗留的 `running` 会话/轮次标记为 `stopped`，避免界面永久卡在运行态。
