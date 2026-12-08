# 飞书机器人极简接入与权限范围

`go-bots` 将飞书机器人接入流程内置到了 Web 面板的 **「飞书机器人 (Connectors)」** 页面，无需手敲终端 bash 脚本，也无需手动复制群 ID (`oc_...`) 或用户 ID (`ou_...`)。

## 一、极简 4 步接入流程

### 前置依赖
本机需安装飞书官方 CLI（面板右上角会自动检测状态）：
```bash
npm install -g @larksuite/cli
```

### 步骤 1：创建企业自建应用
1. 打开 [飞书开发者后台](https://open.feishu.cn/app)，点击「创建企业自建应用」。
2. 在「添加应用能力」中开启 **「机器人」**。
3. 在「凭证与基础信息」中记下 `App ID`（`cli_` 开头）和 `App Secret`。

### 步骤 2：一键批量导入权限
在飞书后台进入 **「权限管理 → 批量导入/导出权限」**，直接粘贴面板中一键复制的权限 JSON（也可直接使用下方内容）：

```json
{
  "scopes": {
    "tenant": [
      "im:message.group_at_msg:readonly",
      "im:message.p2p_msg:readonly",
      "im:message:send_as_bot",
      "im:chat:read",
      "im:chat:readonly",
      "im:chat.group_info:readonly",
      "im:chat.members:read",
      "im:message:readonly",
      "im:message.group_msg",
      "im:message.reactions:write_only",
      "im:resource"
    ],
    "user": []
  }
}
```

| 权限 Scope | 是否必需 | 用途 |
| --- | --- | --- |
| `im:message.group_at_msg:readonly` | 必需 | 接收群里 @ 机器人的消息 |
| `im:message.p2p_msg:readonly` | 必需 | 接收私聊消息 |
| `im:message:send_as_bot` | 必需 | 以机器人身份在原线程回复 |
| `im:chat:read` | 必需 | 拉取机器人已加入的群聊列表 |
| `im:chat:readonly` | 必需 | 读取群组与群成员信息（兼容所有群成员查询接口） |
| `im:chat.group_info:readonly` | 必需 | 读取群聊基础信息（群名、群主等） |
| `im:chat.members:read` | 必需 | 拉取群成员列表与 `open_id` |
| `im:message:readonly` | 必需 | 读取消息基础字段 |
| `im:message.group_msg` | 可选 | 仅当某个群配置为「全部消息（无需 @）」时需要 |
| `im:message.reactions:write_only` | 推荐 | 自动为触发消息添加 `Typing` / `DONE` 表情 |
| `im:resource` | 可选 | 收发图片与文件附件 |

### 步骤 3：在面板填入凭证
在「飞书机器人」页填入名称、`App ID`、`App Secret` 并点击 **「初始化并验证连接」**：
- 后端自动在 `~/.go-bots/feishu/<id>/` 创建隔离配置目录；
- 通过 stdin 安全传入 `App Secret` 初始化 `lark-cli`（明文密钥不落盘到 `connectors.json`）；
- 强制设置 `strict-mode: bot`，防止以个人用户身份越权发消息；
- 自动校验 `/open-apis/bot/v3/info` 并读取机器人的 `open_id`。

> **已有本地脚本？** 如果你此前在 `go-superagent` 中已经初始化过 `~/.local/bin/lark-superagent-xxx`，直接切换到「导入已有本地 CLI」标签页填入绝对路径即可一键复用。

### 步骤 4：一键开启临时长连接并发布
1. 在刚接入的飞书机器人卡片上点击 **「开启临时长连接」**，等待状态变为 **「临时长连接就绪」**（有效期 5 分钟）。
2. 回到飞书后台 **「事件与回调 → 事件配置」**，选择 **「使用长连接接收事件」** 并保存。
3. 添加事件 **「接收消息 (`im.message.receive_v1`)」**。
4. 在 **「版本管理与发布」** 创建版本并发布，然后在飞书客户端将机器人拉入目标群聊。
5. 回到面板点击 **「验证群列表」** 即可看到已加入的群。

## 二、多 Bot 共享与范围控制（Who can ask）

一个飞书机器人可以同时绑定给多个本地 Bot。消息到达后，每个 **Active** 状态且绑定了该连接器的 Bot 按以下顺序独立判定：

1. **开关检查**：`bot.active === true`；暂停的 Bot 不会响应。
2. **发送者过滤**：忽略机器人自己发出的消息及非用户消息。
3. **Who can ask（谁可以和我聊天）**：
   - `only_owner`（**默认**）：仅允许 Owner 本人提问。
   - **免填 `open_id` 机制**：飞书连接器支持保存连接器级默认 Owner（绑定该连接器的所有 Bot 自动继承）。若尚未设置 Owner，你只需在飞书里**首次私聊（DM）该机器人发任意一句话**，系统即自动把你的 `open_id` 认领为默认 Owner 并立即回复；群聊不会触发自动认主，保障安全。
   - `whitelist`：允许 Owner 及白名单中的用户提问。
   - `anyone`：允许接收群/私聊范围内的所有人提问。
   - 在 Bot 设置页也可通过「从飞书群成员快速选择」按人名设为 Owner 或加入白名单。
4. **群聊与私聊范围**：
   - **私聊（DM）**：由 `allowDm` 开关控制。
   - **指定群列表**：每个群可独立设为 `仅 @ 触发` 或 `全部消息`。在 `仅 @ 触发` 的群中，若用户回复该 Bot 已经建立的线程，后续跟进即使未再次 `@` 也会自动续跑该线程。
   - **其他已加入群**：开启 `allowOtherGroups` 后，未单列的群里 `@ 机器人` 也会响应。
5. **重叠告警**：当共享同一个飞书机器人的两个 Active Bot 在相同群/私聊且允许的用户有交集时，面板顶部会自动提示范围重叠，避免两个 Bot 同时抢答。

## 三、消息表情状态与聊天上下文机制

- **表情状态（仅 2 种）**：
  1. **初始/处理中（`Typing`）**：Bot 收到并准入消息的瞬间立即挂上 `Typing` 表情；
  2. **完成（`DONE`）**：回复飞书原线程后自动移除 `Typing` 并挂上 `DONE` 表情。
- **聊天记录上下文**：
  - 每轮执行前，`go-bots` 会自动通过该机器人的专用 `lark-cli` 预拉取当前线程/被引用消息以及最近 N 条会话历史（每个 Bot 可在设置页配置 `contextMessageCount`，默认 `12` 条，范围 `0–50`，`0` 表示关闭自动预拉取；需开通 `im:message.group_msg` / `im:message:readonly`）；
  - 系统指令同时向 Bot 提供当前 `chat_id`、`message_id`、`thread_id` 与隔离的 `lark-cli` 路径，Bot 需要查看更早的历史消息、完整线程或下载图片/文件附件时可直接按需调用。
