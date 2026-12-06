// Mail tools never reach a session: the launch settings deny the known mail connectors, and the guard refuses any
// MCP tool that looks like mail, a connector Claude Code adds later included.
import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error plain JavaScript hook script without types
import { decide, mailTool } from '../hooks/guard.mjs'
import { connectorSettings, MAIL_DENY } from '../src/main/host.ts'

test('mail-shaped MCP tools are recognised, known and unknown', () => {
  for (const t of [
    'mcp__claude_ai_Gmail__search_threads',
    'mcp__claude_ai_Outlook__list_messages',
    'mcp__claude_ai_NewMail__fetch',
    'mcp__claude_ai_Proton_Mail__read',
    'mcp__claude_ai_Zapier__gmail_send_email',
    'mcp__claude_ai_Acme__search_emails',
    'mcp__claude_ai_Acme__list_inbox',
    'mcp__claude_ai_Microsoft_365__search_mail',
    'mcp__claude_ai_Outlook_Work__search',
    'mcp__mailbox__get',
    'mcp__claude_ai_Acme__readMail'
  ])
    assert.equal(mailTool(t), true, t)
})

test('other tools are not taken for mail', () => {
  for (const t of [
    'mcp__claude_ai_vidIQ__get_thumbnail',
    'mcp__claude_ai_Alpha_Vantage_MCP_Server__TIME_SERIES_DAILY',
    'mcp__claude_ai_Financial_Datasets__get_crypto_exchange_rates',
    'mcp__jarvis__intraday',
    'mcp__jarvis__inbox',
    'mcp__claude_ai_Alpha_Vantage_MCP_Server__EARNINGS_OUTLOOK',
    'mcp__claude-in-chrome__navigate',
    'Bash',
    'Read'
  ])
    assert.equal(mailTool(t), false, t)
})

test('the guard refuses an unknown mail tool for any session, and it cannot be approved', () => {
  for (const grants of [{}, { lead: 'shop' }]) {
    const d = decide({ tool_name: 'mcp__claude_ai_NewMail__search', tool_input: { q: 'receipt' } }, '', '', grants)
    assert.equal(d.allow, false)
    assert.match(d.message, /mail/i)
    assert.match(d.message, /cannot be approved/)
  }
})

test('the Director and front voice are refused any claude.ai connector tool', () => {
  const d = decide({ tool_name: 'mcp__claude_ai_vidIQ__search', tool_input: {} }, '', '', {})
  assert.equal(d.allow, false)
  assert.match(d.message, /connector/)
  // A lead (started with `connectors`) keeps the connectors that are not mail, and Jarvis's own tools pass for all.
  assert.notEqual(decide({ tool_name: 'mcp__claude_ai_vidIQ__search', tool_input: {} }, '', '', { lead: 'shop' }).message, d.message)
  for (const grants of [{}, { lead: 'shop' }]) assert.doesNotMatch(String(decide({ tool_name: 'mcp__jarvis__inbox', tool_input: {} }, '', '', grants).message ?? ''), /mail|connector/)
})

test('launch settings: connectors off unless asked for, mail connectors denied always', () => {
  const off = connectorSettings(false)
  assert.equal(off.disableClaudeAiConnectors, true)
  assert.deepEqual(off.permissions.deny, MAIL_DENY)
  const on = connectorSettings(true)
  assert.equal(on.disableClaudeAiConnectors, undefined)
  assert.deepEqual(on.permissions.deny, MAIL_DENY)
  assert.ok(MAIL_DENY.includes('mcp__claude_ai_Gmail'))
  assert.ok(MAIL_DENY.includes('mcp__claude_ai_Outlook'))
  // Only the documented forms: a whole server, mcp__<server>, with no glob in the server name.
  for (const rule of MAIL_DENY) assert.match(rule, /^mcp__[A-Za-z0-9_-]+$/)
})
