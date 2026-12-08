export interface FeishuPermissionSpec {
  scope: string
  required: boolean
  summary: string
}

export const FEISHU_BOT_PERMISSIONS: readonly FeishuPermissionSpec[] = [
  { scope: 'im:message.group_at_msg:readonly', required: true, summary: '接收群里 @ 机器人的消息' },
  { scope: 'im:message.p2p_msg:readonly', required: true, summary: '接收单聊（私聊）消息' },
  { scope: 'im:message:send_as_bot', required: true, summary: '以机器人身份回复飞书消息与线程' },
  { scope: 'im:chat:read', required: true, summary: '拉取机器人已加入的群聊列表（供面板勾选）' },
  { scope: 'im:chat:readonly', required: true, summary: '读取群组与群成员信息（兼容所有群成员查询接口）' },
  { scope: 'im:chat.group_info:readonly', required: true, summary: '读取群聊基础信息（群名、群主等）' },
  { scope: 'im:chat.members:read', required: true, summary: '拉取群成员姓名与 open_id（供面板勾选白名单）' },
  { scope: 'im:message:readonly', required: true, summary: '读取消息基础信息' },
  { scope: 'im:message.group_msg', required: false, summary: '可选：接收群内全部消息（不 @ 也触发时必须开通）' },
  { scope: 'im:message.reactions:write_only', required: false, summary: '推荐：为触发消息添加 Typing / DONE 表情反馈' },
  { scope: 'im:resource', required: false, summary: '可选：上传和下载消息中的图片或文件附件' },
]

export const FEISHU_PERMISSIONS_IMPORT_JSON = JSON.stringify(
  {
    scopes: {
      tenant: FEISHU_BOT_PERMISSIONS.map(item => item.scope),
      user: [],
    },
  },
  null,
  2,
)

export const FEISHU_SETUP_GUIDE = {
  consoleUrl: 'https://open.feishu.cn/app',
  permissions: FEISHU_BOT_PERMISSIONS,
  batchImportJson: FEISHU_PERMISSIONS_IMPORT_JSON,
  steps: [
    {
      title: '1. 创建企业自建应用并开启机器人能力',
      detail: '打开飞书开放平台，创建企业自建应用，在「添加应用能力」中启用「机器人」，并从「凭证与基础信息」复制 App ID（cli_ 开头）与 App Secret。',
    },
    {
      title: '2. 批量导入应用身份权限',
      detail: '进入「权限管理 → 批量导入/导出权限」，粘贴下方一键复制的权限 JSON，勾选全部应用身份权限并确认开通。',
    },
    {
      title: '3. 在本页面填写凭证并初始化连接',
      detail: '填写 App ID 与 App Secret，go-bots 会自动在本地创建隔离的 lark-cli 配置并设为严格机器人模式（strict-mode: bot），无需手动敲终端脚本。',
    },
    {
      title: '4. 开启临时长连接并在飞书后台保存事件订阅',
      detail: '点击下方「开启临时长连接」，待状态变为绿灯后，在飞书后台「事件与回调 → 事件配置」选择「使用长连接接收事件」保存，并添加「接收消息 (im.message.receive_v1)」事件，最后发布应用版本并把机器人拉入群聊。',
    },
  ],
}
