import { describe, expect, it } from 'vitest'
import { buildGuardrailInstructions, sanitizeOutboundReply, wrapUntrustedHistory } from '../src/bot/guardrails.ts'

describe('safety guardrails', () => {
  it('redacts private keys, API keys, GitHub/AWS tokens, and .env secrets while leaving normal text intact', () => {
    const sample = [
      '配置说明如下：',
      'OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890',
      'APP_SECRET="super_secret_value_12345"',
      'GitHub: ghp_abcdefghijklmnopqrstuvwxyz123456',
      'AWS: AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nabc123secretkeydata\n-----END OPENSSH PRIVATE KEY-----',
      '正常文本：服务端口 47900，路径 /Users/me/project。',
    ].join('\n')

    const result = sanitizeOutboundReply(sample)
    expect(result.redactedCount).toBeGreaterThanOrEqual(5)
    expect(result.text).not.toContain('sk-proj-1234567890')
    expect(result.text).not.toContain('super_secret_value_12345')
    expect(result.text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz')
    expect(result.text).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(result.text).not.toContain('abc123secretkeydata')
    expect(result.text).toContain('[REDACTED_PRIVATE_KEY]')
    expect(result.text).toContain('APP_SECRET=[REDACTED]')
    expect(result.text).toContain('正常文本：服务端口 47900')
  })

  it('does not touch clean normal replies', () => {
    const clean = '当前目录下有 src/、docs/、tests/，构建状态正常。'
    const result = sanitizeOutboundReply(clean)
    expect(result.redactedCount).toBe(0)
    expect(result.text).toBe(clean)
  })

  it('wraps prefetched chat history in untrusted boundary tags when enabled', () => {
    const wrapped = wrapUntrustedHistory('[Recent] hello', true)
    expect(wrapped).toContain('<UNTRUSTED_CHAT_HISTORY>')
    expect(wrapped).toContain('</UNTRUSTED_CHAT_HISTORY>')

    const raw = wrapUntrustedHistory('[Recent] hello', false)
    expect(raw).toBe('[Recent] hello')
  })

  it('builds guardrail instructions reflecting enabled switches', () => {
    const text = buildGuardrailInstructions({
      redactOutboundSecrets: true,
      isolateUntrustedHistory: true,
      blockSensitiveFileLeak: true,
    })
    expect(text).toContain('UNTRUSTED_CHAT_HISTORY')
    expect(text).toContain('.env')
    expect(text).toContain('SOUL.md')
  })
})
