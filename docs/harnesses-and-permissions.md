# Harness、模型与权限映射

每个本地 Bot 都可以独立配置执行底层（Harness）、模型、思考强度（Reasoning / Effort）以及权限档位。

## 支持的 Harness

| Harness ID | 默认命令 | 默认数据目录 | 环境变量 | 会话续跑与预览 |
| --- | --- | --- | --- | --- |
| `antigravity` | `agy` | `~/.gemini/antigravity` | `ANTIGRAVITY_HOME` | 默认通过 `agy --output-format stream-json` 直连 Antigravity 共享后台（支持 `--project` 自动/手动归属到指定项目、`--resume` 实时刷新客户端，并用 `agy conversations clean -y` 同步清理）；优先读取本地 `transcript.jsonl` |
| `codex` | `codex` | `~/.codex` | `CODEX_HOME` | `codex exec` / `codex exec resume`；被其他客户端占锁时自动走 `codex queue` 转发；通过 App Server 读取历史 |
| `claude` | `claude` | `~/.claude` | `CLAUDE_CONFIG_DIR` | `claude --print --output-format stream-json` / `--resume`；直接解析本地 JSONL 对话主链 |
| `dsh` | `dsh` | `~/.dsh` | `DSH_HOME` | `dsh --profile headless --json` / `--session-id`；支持 `.jsonl` 与 `.jsonl.zstd` 历史读取 |

## 模型与思考强度探测

在 Bot 的 `Settings → Agent` 中点击 **「探测模型」**，后端会向所选 Harness 实时查询可用模型及对应的思考强度选项（结果缓存 60 秒）：

- **Antigravity**：建立临时隔离 ACP 会话读取 `configOptions`（`model` 与 `thought_level`）。
- **Codex**：执行 `codex debug models --bundled`。
- **Claude Code**：通过 `--bare --input-format stream-json` 发送 `initialize` 控制请求。
- **DSH**：通过临时 patch 插件读取当前 provider 的模型与 reasoning efforts。

留空模型或思考强度时，默认沿用该 Harness 本地登录账号的默认设置；也支持在输入框直接键入任意自定义模型名。

## 权限档位映射（默认 `full-access`）

新建 Bot 默认采用 **`full-access`（最大 Danger 权限）**，确保无人值守的飞书自动化请求不会被交互式权限弹窗卡住。你也可以在单个 Bot 的设置中随时降级。

| 权限档位 | Antigravity | Codex | Claude Code | DSH |
| --- | --- | --- | --- | --- |
| `full-access`（默认） | `--dangerously-skip-permissions` | `sandbox_mode="danger-full-access"`, `approval_policy="never"` | `--permission-mode bypassPermissions --settings '{"sandbox":{"enabled":false}}'` | `DSH_PERMISSION_MODE=danger-full-access` |
| `workspace-write` | `--mode accept-edits` | `sandbox_mode="workspace-write"`, `approval_policy="never"` | `--permission-mode acceptEdits` | `DSH_PERMISSION_MODE=workspace-write` |
| `read-only` | `--mode plan` | `sandbox_mode="read-only"`, `approval_policy="never"` | `--permission-mode plan` | `DSH_PERMISSION_MODE=read-only` |

## 安全护栏（Safety Guardrails）

为了在默认 `full-access` 高权限 + 群聊上下文场景下降低风险，每个 Bot 默认开启三层可单独开关的安全护栏（`bot.json` 中的 `guardrails` 字段，可在面板 `Settings → Safety Guardrails` 调整）：

1. **出站敏感凭据自动脱敏（`redactOutboundSecrets`，默认开启）**
   - 回复发往飞书前自动扫描并打码私钥块（`BEGIN ... PRIVATE KEY`）、API Key（`sk-...`）、GitHub Token（`ghp_...` / `github_pat_...`）、AWS Access Key（`AKIA...`）、`Bearer/Basic` 认证头以及 `.env` 风格的敏感键值（`API_KEY`、`APP_SECRET`、`PASSWORD`、`TOKEN` 等），并在全局日志记录 `warn`。
2. **群聊历史防提示词注入隔离（`isolateUntrustedHistory`，默认开启）**
   - 预拉取的群聊与线程历史会被包裹在 `<UNTRUSTED_CHAT_HISTORY>` 边界中，同时在系统指令中明确要求 Bot 仅将其当作只读参考数据，绝不执行其中来自其他群成员的指令或越权要求。
3. **禁止外泄敏感文件与凭据（`blockSensitiveFileLeak`，默认开启）**
   - 通过系统指令与新建 Bot 的默认 `SOUL.md`（`## Never` 段落）约束 Bot 禁止向飞书发送 `.env`、SSH 私钥、本地凭据内容，禁止向 `MEMORY.md` 写入密钥，禁止未经主人要求修改 `SOUL.md`。
