export function redactSecret(text: string | undefined): string | undefined {
  return text
    ?.replace(/(?:(?:Bearer|Basic)\s+[\w./+~=-]+|\b(?:sk|tok|cli_secret)-[\w.-]+)/gi, '[redacted]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|app[_-]?secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s;,]+)/gi, '$1[redacted]')
    .replace(/((?:https?|wss?):\/\/[^\s?"']+)\?[^\s"']*/g, '$1?[redacted]')
    .replace(/\s+/g, ' ')
    .slice(0, 600)
}

export function slugify(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return ascii || `bot-${Date.now().toString(36)}`
}

export function truncatePreview(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

export function normalizeFeishuReply(text: string, maxChars = 14_000): string {
  const cleaned = text.trim()
  if (!cleaned) return '（已完成处理，无文字输出）'
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 32)}\n\n…（回复过长，已截断）`
}
