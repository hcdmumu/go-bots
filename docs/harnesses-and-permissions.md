# Harness、模型与权限映射

每个本地 Bot 都可以独立配置执行底层（Harness）、模型、思考强度（Reasoning / Effort）以及权限档位。

## 支持的 Harness

| Harness ID | 默认命令 | 默认数据目录 | 环境变量 | 会话续跑与预览 |
| --- | --- | --- | --- | --- |
| `antigravity` | `agy` | `~/.gemini/antigravity` | `ANTIGRAVITY_HOME` | 通过 ACP 连接池运行与续跑；优先读取本地 `transcript.jsonl` |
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
| `full-access`（默认） | `--dangerously-skip-permissions` + 自动批准权限请求 | `sandbox_mode="danger-full-access"`, `approval_policy="never"` | `--permission-mode bypassPermissions --settings '{"sandbox":{"enabled":false}}'` | `DSH_PERMISSION_MODE=danger-full-access` |
| `workspace-write` | 不带 skip-permissions 标志，自动批准常规请求 | `sandbox_mode="workspace-write"`, `approval_policy="never"` | `--permission-mode acceptEdits` | `DSH_PERMISSION_MODE=workspace-write` |
| `read-only` | 切换为 `plan` 模式，拒绝修改类权限请求 | `sandbox_mode="read-only"`, `approval_policy="never"` | `--permission-mode plan` | `DSH_PERMISSION_MODE=read-only` |
