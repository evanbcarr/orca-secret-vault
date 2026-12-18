import { defineCheck } from 'orca/testing'

const now = Date.now()
const MIN = 60 * 1000
const policy = { audit: true, approval: 'off', allow: null, rotateEveryDays: 90 }
const valid = { state: 'valid', label: 'Anthropic API key', admin: false, tooltip: 'Appears valid: Anthropic API key. Shape check only; not tested with Anthropic.' }
const admin = { state: 'valid', label: 'Anthropic Admin key', admin: true, tooltip: 'Appears valid: Anthropic Admin key. Admin keys manage the organization and cannot call the Messages API.' }
const key = (name: string, extra: Record<string, unknown> = {}) => ({ name, createdAt: now - 3 * 24 * 60 * MIN, changedAt: now - 24 * 60 * MIN, length: 106, hint: 'QRSTUV', format: valid, override: {}, policy, status: 'ok', ...extra })

const requests = {
  'vault.overview': () => [{
    id: 'P', name: 'Demo project', known: true, policy: {}, global: policy,
    keys: [
      key('ANTHROPIC_API_KEY_INFERENCE_FOR_A_VERY_LONG_PROJECT_NAME'),
      key('ANTHROPIC_API_KEY', { format: admin, length: 110, hint: 'AAAAAA' }),
      key('OPENAI_API_KEY', { status: 'expiring', expiresAt: now + 5 * 24 * 60 * MIN }),
      key('OLD', { status: 'expired', expiresAt: now - 24 * 60 * MIN, length: 40, hint: 'OLD123' })
    ]
  }],
  'vault.audit': () => [
    { at: now - 5 * MIN, name: 'ANTHROPIC_API_KEY_INFERENCE', action: 'run', agent: 'claude-code', terminal: 'term_8f3a1c', outcome: 'exit 0', executable: 'docker' },
    { at: now - 7 * MIN, name: 'ANTHROPIC_API_KEY_INFERENCE', action: 'approved', agent: 'codex-mcp-client', outcome: 'Allow once', executable: 'curl' },
    { at: now - 8 * MIN, name: 'ANTHROPIC_API_KEY', action: 'denied', agent: 'grok', outcome: 'not on allowlist', executable: 'curl' },
    { at: now - 9 * MIN, name: 'ANTHROPIC_API_KEY', action: 'inspect', agent: 'claude-code', outcome: 'ok' }
  ],
  'setup.status': () => [{ agent: 'claude', state: 'registered' }, { agent: 'codex', state: 'missing' }, { agent: 'grok', state: 'notinstalled' }]
}

export default defineCheck({
  keys: { requests },
  activity: { requests, persisted: { plugin: { 'vault-tab': 'activity' } } },
  setup: { requests, persisted: { plugin: { 'vault-tab': 'setup' } } }
})
