// Known API key shapes. No imports: the panel runs in a browser frame and may load this file.
//
// Sources, checked 2026-11-21:
//   gitleaks   the default rules in github.com/gitleaks/gitleaks, config/gitleaks.toml on master (222 rules)
//   openrouter the "Detected Secret Formats" page of the OpenRouter Secrets guardrail
//   observed   reported by the owner from a working key
//   community  a provider's prefix listed by secondary sources; the body is not verified
//
// "structure" means the whole pattern, length included, comes from a scanner rule. "prefix" means only the
// start is known, so any long enough body passes. Matching is a shape check. It never contacts the provider.

export type FormatSource = 'gitleaks' | 'openrouter' | 'observed' | 'community'

export type KeyFormat = {
  id: string
  provider: string
  label: string
  /** Matches the whole key. */
  pattern: RegExp
  /** A literal start, used to say "starts like X but the rest is off". Omit when too generic. */
  prefix?: string
  source: FormatSource
  strength: 'structure' | 'prefix'
  /** An administrative key: valid, but worth a second look before handing it to an agent. */
  admin?: boolean
  /** One short line for the hover text of an administrative key. */
  adminTip?: string
  note?: string
}

const SLACK_APP = /^xapp-\d-[A-Z0-9]+-\d+-[a-z0-9]+$/i

export const FORMATS: KeyFormat[] = [
  { id: 'anthropic-admin', provider: 'Anthropic', label: 'Anthropic Admin key', pattern: /^sk-ant-admin01-[A-Za-z0-9_-]{93}AA$/, prefix: 'sk-ant-admin01-', source: 'gitleaks', strength: 'structure', admin: true, adminTip: 'Manages the organization; cannot call the Messages API.', note: 'Admin keys manage the organization and cannot call the Messages API.' },
  { id: 'anthropic-api', provider: 'Anthropic', label: 'Anthropic API key', pattern: /^sk-ant-api03-[A-Za-z0-9_-]{93}AA$/, prefix: 'sk-ant-api03-', source: 'gitleaks', strength: 'structure' },
  { id: 'anthropic-usr', provider: 'Anthropic', label: 'Anthropic API key (sk-ant-usr)', pattern: /^sk-ant-usr-[A-Za-z0-9_-]{60,}$/, prefix: 'sk-ant-usr-', source: 'observed', strength: 'prefix', note: 'Reported working with the Messages API at 106 characters.' },
  { id: 'openai-admin', provider: 'OpenAI', label: 'OpenAI admin key', pattern: /^sk-admin-[A-Za-z0-9_-]{40,}$/, prefix: 'sk-admin-', source: 'gitleaks', strength: 'prefix', admin: true, adminTip: 'Manages the organization.', note: 'Admin keys manage the organization.' },
  { id: 'openai-project', provider: 'OpenAI', label: 'OpenAI project or service-account key', pattern: /^sk-(?:proj|svcacct)-[A-Za-z0-9_-]{40,}$/, prefix: 'sk-proj-', source: 'gitleaks', strength: 'prefix' },
  { id: 'openai-legacy', provider: 'OpenAI', label: 'OpenAI key (legacy)', pattern: /^sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}$/, source: 'gitleaks', strength: 'structure' },
  { id: 'openrouter', provider: 'OpenRouter', label: 'OpenRouter key', pattern: /^sk-or-v1-[a-f0-9]{64}$/, prefix: 'sk-or-v1-', source: 'openrouter', strength: 'structure' },
  { id: 'xai', provider: 'xAI', label: 'xAI key', pattern: /^xai-[A-Za-z0-9]{40,}$/, prefix: 'xai-', source: 'community', strength: 'prefix' },
  { id: 'groq', provider: 'Groq', label: 'Groq key', pattern: /^gsk_[A-Za-z0-9]{40,}$/, prefix: 'gsk_', source: 'community', strength: 'prefix' },
  { id: 'perplexity', provider: 'Perplexity', label: 'Perplexity key', pattern: /^pplx-[A-Za-z0-9]{48}$/, prefix: 'pplx-', source: 'gitleaks', strength: 'structure' },
  { id: 'huggingface', provider: 'Hugging Face', label: 'Hugging Face token', pattern: /^hf_[A-Za-z]{34}$/, prefix: 'hf_', source: 'gitleaks', strength: 'structure' },
  { id: 'huggingface-org', provider: 'Hugging Face', label: 'Hugging Face organization token', pattern: /^api_org_[A-Za-z]{34}$/, prefix: 'api_org_', source: 'gitleaks', strength: 'structure' },
  { id: 'github-pat', provider: 'GitHub', label: 'GitHub personal access token', pattern: /^ghp_[0-9a-zA-Z]{36}$/, prefix: 'ghp_', source: 'gitleaks', strength: 'structure' },
  { id: 'github-oauth', provider: 'GitHub', label: 'GitHub OAuth token', pattern: /^gho_[0-9a-zA-Z]{36}$/, prefix: 'gho_', source: 'gitleaks', strength: 'structure' },
  { id: 'github-app', provider: 'GitHub', label: 'GitHub app token', pattern: /^gh[us]_[0-9a-zA-Z]{36}$/, prefix: 'ghu_', source: 'gitleaks', strength: 'structure' },
  { id: 'github-refresh', provider: 'GitHub', label: 'GitHub refresh token', pattern: /^ghr_[0-9a-zA-Z]{36}$/, prefix: 'ghr_', source: 'gitleaks', strength: 'structure' },
  { id: 'github-fine-grained', provider: 'GitHub', label: 'GitHub fine-grained token', pattern: /^github_pat_\w{82}$/, prefix: 'github_pat_', source: 'gitleaks', strength: 'structure' },
  { id: 'gitlab-pat', provider: 'GitLab', label: 'GitLab personal access token', pattern: /^glpat-[A-Za-z0-9_-]{20,}$/, prefix: 'glpat-', source: 'openrouter', strength: 'prefix' },
  { id: 'aws-access-key-id', provider: 'AWS', label: 'AWS access key ID', pattern: /^(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}$/, source: 'gitleaks', strength: 'structure', note: 'This is the ID half only; the secret key has no recognizable shape.' },
  { id: 'google-api', provider: 'Google', label: 'Google API key', pattern: /^AIza[\w-]{35}$/, prefix: 'AIza', source: 'gitleaks', strength: 'structure' },
  { id: 'stripe', provider: 'Stripe', label: 'Stripe secret or restricted key', pattern: /^(?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99}$/, prefix: 'sk_', source: 'gitleaks', strength: 'structure' },
  { id: 'slack-bot', provider: 'Slack', label: 'Slack bot token', pattern: /^xoxb-[0-9]{10,13}-[0-9]{10,13}[a-zA-Z0-9-]*$/, prefix: 'xoxb-', source: 'gitleaks', strength: 'structure' },
  { id: 'slack-user', provider: 'Slack', label: 'Slack user token', pattern: /^xox[pe](?:-[0-9]{10,13}){3}-[a-zA-Z0-9-]{28,34}$/, prefix: 'xoxp-', source: 'gitleaks', strength: 'structure' },
  { id: 'slack-app', provider: 'Slack', label: 'Slack app token', pattern: SLACK_APP, prefix: 'xapp-', source: 'gitleaks', strength: 'structure' },
  { id: 'npm', provider: 'npm', label: 'npm access token', pattern: /^npm_[a-z0-9]{36}$/i, prefix: 'npm_', source: 'gitleaks', strength: 'structure' },
  { id: 'sendgrid', provider: 'SendGrid', label: 'SendGrid key', pattern: /^SG\.[a-zA-Z0-9=_\-.]{66}$/, prefix: 'SG.', source: 'gitleaks', strength: 'structure' },
  { id: 'twilio', provider: 'Twilio', label: 'Twilio API key SID', pattern: /^SK[0-9a-fA-F]{32}$/, source: 'gitleaks', strength: 'structure' },
  { id: 'digitalocean', provider: 'DigitalOcean', label: 'DigitalOcean token', pattern: /^do[pro]_v1_[a-f0-9]{64}$/, prefix: 'dop_v1_', source: 'gitleaks', strength: 'structure' },
  { id: 'linear', provider: 'Linear', label: 'Linear API key', pattern: /^lin_api_[a-zA-Z0-9]{40}$/, prefix: 'lin_api_', source: 'gitleaks', strength: 'structure' },
  { id: 'shopify', provider: 'Shopify', label: 'Shopify access token', pattern: /^shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}$/, prefix: 'shp', source: 'gitleaks', strength: 'structure' },
  { id: 'notion', provider: 'Notion', label: 'Notion integration token', pattern: /^ntn_[0-9]{11}[A-Za-z0-9]{35}$/, prefix: 'ntn_', source: 'gitleaks', strength: 'structure' },
  { id: 'pypi', provider: 'PyPI', label: 'PyPI upload token', pattern: /^pypi-AgEIcHlwaS5vcmc[\w-]{50,1000}$/, prefix: 'pypi-', source: 'gitleaks', strength: 'structure' },
  { id: 'postman', provider: 'Postman', label: 'Postman API key', pattern: /^PMAK-[a-fA-F0-9]{24}-[a-fA-F0-9]{34}$/, prefix: 'PMAK-', source: 'gitleaks', strength: 'structure' },
  { id: 'heroku', provider: 'Heroku', label: 'Heroku API key', pattern: /^HRKU-AA[0-9a-zA-Z_-]{58}$/, prefix: 'HRKU-', source: 'gitleaks', strength: 'structure' },
  { id: 'planetscale', provider: 'PlanetScale', label: 'PlanetScale token', pattern: /^pscale_(?:tkn|pw|oauth)_[\w=.-]{32,64}$/, prefix: 'pscale_', source: 'gitleaks', strength: 'structure' },
  { id: 'sentry-user', provider: 'Sentry', label: 'Sentry user token', pattern: /^sntryu_[a-f0-9]{64}$/, prefix: 'sntryu_', source: 'gitleaks', strength: 'structure' },
  { id: 'databricks', provider: 'Databricks', label: 'Databricks token', pattern: /^dapi[a-f0-9]{32}(?:-\d)?$/, prefix: 'dapi', source: 'openrouter', strength: 'structure' },
  { id: 'google-oauth-secret', provider: 'Google', label: 'Google OAuth client secret', pattern: /^GOCSPX-[A-Za-z0-9_-]{20,}$/, prefix: 'GOCSPX-', source: 'openrouter', strength: 'prefix' }
]

export type FormatState = 'valid' | 'suspect' | 'unknown'
export type StoredFormat = { state: FormatState; id?: string }
export type FormatView = { state: FormatState; label?: string; admin: boolean; tooltip: string }

/** Which known shape a key has. Stored with the key's record; never includes the key. */
export function classify(value: string): StoredFormat {
  const exact = FORMATS.find((f) => f.pattern.test(value))
  if (exact) return { state: 'valid', id: exact.id }
  let best: KeyFormat | undefined
  for (const f of FORMATS) {
    if (f.prefix && value.startsWith(f.prefix) && (!best || f.prefix.length > (best.prefix?.length ?? 0))) best = f
  }
  return best ? { state: 'suspect', id: best.id } : { state: 'unknown' }
}

/** Hover text: a few short lines, because Orca draws a tooltip as written and a long line runs across the screen. */
export function viewOf(stored: StoredFormat | undefined): FormatView {
  const f = stored?.id ? FORMATS.find((x) => x.id === stored.id) : undefined
  if (stored?.state === 'valid' && f) {
    const lines = [`Appears valid: ${f.label}`]
    if (f.admin) lines.push(f.adminTip ?? 'Administrative key.')
    else if (f.strength === 'prefix') lines.push('Length not verified.')
    lines.push(`Shape check only; not tested with ${f.provider}.`)
    return { state: 'valid', label: f.label, admin: f.admin === true, tooltip: lines.join('\n') }
  }
  if (stored?.state === 'suspect' && f) {
    return { state: 'suspect', label: f.label, admin: false, tooltip: `Starts like ${f.label},\nbut the length or characters are off.\nIt may be cut off or mistyped.` }
  }
  return { state: 'unknown', admin: false, tooltip: 'Format not recognized.\nNormal for services outside the list.' }
}

/** One line for an agent: what the key looks like, nothing of its value. */
export function describeFormat(value: string): string {
  const v = viewOf(classify(value))
  if (v.state === 'valid') return `${v.label}, format appears valid${v.admin ? ` (${FORMATS.find((f) => f.label === v.label)?.note ?? 'administrative key'})` : ''}`
  if (v.state === 'suspect') return `starts like a ${v.label} but the length or characters are off; it may be cut off or mistyped`
  return 'unrecognized format'
}

/** The environment variable name people usually give each kind of key. Used to suggest a name, never to rename silently. */
export const ENV_NAME: Record<string, string> = {
  'anthropic-api': 'ANTHROPIC_API_KEY',
  'anthropic-usr': 'ANTHROPIC_API_KEY',
  'anthropic-admin': 'ANTHROPIC_ADMIN_KEY',
  'openai-project': 'OPENAI_API_KEY',
  'openai-legacy': 'OPENAI_API_KEY',
  'openai-admin': 'OPENAI_ADMIN_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
  groq: 'GROQ_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  huggingface: 'HF_TOKEN',
  'github-pat': 'GITHUB_TOKEN',
  'github-oauth': 'GITHUB_TOKEN',
  'github-app': 'GITHUB_TOKEN',
  'github-fine-grained': 'GITHUB_TOKEN',
  'gitlab-pat': 'GITLAB_TOKEN',
  'google-api': 'GOOGLE_API_KEY',
  stripe: 'STRIPE_SECRET_KEY',
  npm: 'NPM_TOKEN',
  sendgrid: 'SENDGRID_API_KEY',
  digitalocean: 'DIGITALOCEAN_TOKEN',
  linear: 'LINEAR_API_KEY'
}

export type FoundKey = { id: string; label: string; state: 'valid' | 'suspect' }
export type CaughtKey = FoundKey & { value: string; name?: string }

const CAPS_NAME = /^[A-Z][A-Z0-9_]{1,63}$/

/**
 * Finds recognized keys inside ordinary text, such as a chat message, with the name written next to each when there is one
 * (`NAME=key`, `NAME: key`, `NAME key`). It splits on whitespace, strips quotes and punctuation, and also tries what follows
 * `=` or `:`. A shape that only starts like a key counts when it is long and has a digit, so ordinary words are left alone.
 * The result holds the key itself: only code that stores it may keep it, and nothing may log or show it.
 */
export function findKeys(text: string): CaughtKey[] {
  const found = new Map<string, CaughtKey>()
  const tokens = text.split(/\s+/)
  tokens.forEach((raw, index) => {
    if (raw.length < 12) return
    const trimmed = raw.replace(/^[("'`<[{]+|[)"'`>\]},;.]+$/g, '')
    const candidates: { value: string; name?: string }[] = [{ value: trimmed }]
    for (const sep of ['=', ':']) {
      const at = trimmed.indexOf(sep)
      if (at > 0) candidates.push({ value: trimmed.slice(at + 1).replace(/^["'`]+|["'`]+$/g, ''), name: trimmed.slice(0, at) })
    }
    const before = (tokens[index - 1] ?? '').replace(/[:=]+$/, '')
    for (const c of candidates) {
      if (c.value.length < 12) continue
      const r = classify(c.value)
      if (r.state === 'unknown' || !r.id) continue
      if (r.state === 'suspect' && !(c.value.length >= 20 && /\d/.test(c.value))) continue
      const f = FORMATS.find((x) => x.id === r.id)
      if (!f) continue
      const written = (c.name ?? (CAPS_NAME.test(before) ? before : undefined))?.toUpperCase().replace(/[.\s-]+/g, '_')
      // A name that is itself a recognized key (an AWS access key ID before its secret, say) is a value, not a name, and must not be shown or logged as one.
      const asWritten = c.name ?? (CAPS_NAME.test(before) ? before : '')
      const name = written && CAPS_NAME.test(written) && classify(asWritten).state === 'unknown' && classify(written).state === 'unknown' ? written : undefined
      found.set(c.value, { id: f.id, label: f.label, state: r.state, value: c.value, ...(name ? { name } : {}) })
    }
  })
  return [...found.values()]
}

/** What kinds of key a text holds, never any of the key. Only keys with a recognized, correct shape: a string that merely starts like one is ignored. */
export function scanText(text: string): FoundKey[] {
  const seen = new Map<string, FoundKey>()
  for (const k of findKeys(text)) if (k.state === 'valid') seen.set(k.id, { id: k.id, label: k.label, state: k.state })
  return [...seen.values()]
}
