import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import type { Rule, Approval } from './rules'
import type { StoredFormat } from './formats'

export { parseRules, formatRules } from './rules'
export type { Rule, Approval } from './rules'

export const DAY = 24 * 60 * 60 * 1000
export const AUDIT_MAX_EVENTS = 1000
export const AUDIT_MAX_AGE = 90 * DAY

export type Policy = {
  audit: boolean
  approval: Approval
  /** null means no allowlist: any command may use the key. */
  allow: Rule[] | null
  rotateEveryDays: number
}

export const DEFAULT_POLICY: Policy = { audit: true, approval: 'off', allow: null, rotateEveryDays: 90 }

export type ProjectPolicy = Partial<Policy>
export type KeyOverride = Partial<Policy>

export type KeyMeta = {
  createdAt: number
  changedAt: number
  lastUsedAt?: number
  length: number
  expiresAt?: number
  override: KeyOverride
  /** Hashes of exact commands the owner chose to always allow. */
  approvedCommands: string[]
  /** Sites the owner allowed this key to be sent to by `authenticated_request` (host and port). */
  hosts?: string[]
  /** The reminder stage last sent, so each is sent once. */
  reminded?: string
  /** The last 6 characters, kept only for keys of 30 or more characters, so the panel can tell two keys apart. */
  hint?: string
  /** True once `length` and `hint` have been read from the value (older records start without them). */
  hinted?: boolean
  /** The key's recognized shape (never the key). */
  fmt?: StoredFormat
  /** Changes on every save of a value. An approval is bound to it, so it cannot attach to a replacement. */
  rev?: string
}

export const HINT_MIN_LENGTH = 30
export const HINT_LENGTH = 6
export const hintOf = (value: string): string | undefined => (value.length >= HINT_MIN_LENGTH ? value.slice(-HINT_LENGTH) : undefined)

/** Key override, then project policy, then the global default from Settings, then the built-in default. */
export function resolvePolicy(project: ProjectPolicy | undefined, override: KeyOverride | undefined, base: Policy = DEFAULT_POLICY): Policy {
  const out: Policy = { ...base }
  for (const layer of [project, override]) {
    if (!layer) continue
    if (layer.audit !== undefined) out.audit = layer.audit
    if (layer.approval !== undefined) out.approval = layer.approval
    if (layer.allow !== undefined) out.allow = layer.allow
    if (layer.rotateEveryDays !== undefined) out.rotateEveryDays = layer.rotateEveryDays
  }
  return out
}

function glob(pattern: string, text: string): boolean {
  const parts = pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${parts.join('.*')}$`, 's').test(text)
}

export function matchRule(rule: Rule, argv: string[]): boolean {
  if (argv.length === 0) return false
  // A bare name matches only a bare name, so ./curl or /tmp/x/curl never passes for a rule written as curl.
  const exeOk = argv[0] === rule.executable
  if (!exeOk) return false
  const rest = argv.slice(1)
  const open = rule.args.at(-1) === '...'
  const patterns = open ? rule.args.slice(0, -1) : rule.args
  if (open ? rest.length < patterns.length : rest.length !== patterns.length) return false
  return patterns.every((p, i) => glob(p, rest[i]))
}

export function allowed(rules: Rule[] | null, argv: string[]): boolean {
  return rules === null || rules.some((rule) => matchRule(rule, argv))
}

export function commandHash(argv: string[] | undefined, shell: string | undefined): string {
  return createHash('sha256').update(JSON.stringify(argv ?? shell ?? '')).digest('hex').slice(0, 16)
}

export function executableOf(argv: string[] | undefined, shell: string | undefined): string {
  if (argv?.length) return basename(argv[0])
  return shell ? (shell.trim().split(/\s+/)[0] ?? '') : ''
}

export { describeFormat as formatOf } from './formats'

export type AuditAction = 'request' | 'replace' | 'delete' | 'run' | 'denied' | 'approved' | 'inspect' | 'expired' | 'http' | 'copy'
export type AuditEvent = {
  at: number
  name: string
  action: AuditAction
  agent: string
  outcome: string
  executable?: string
  /** The site a web request went to or was refused for (never the address or path). */
  site?: string
  hash?: string
  /** The Orca terminal the agent runs in, when its environment names one. */
  terminal?: string
}

export function pruneAudit(events: AuditEvent[], now: number): AuditEvent[] {
  return events.filter((e) => now - e.at <= AUDIT_MAX_AGE).slice(-AUDIT_MAX_EVENTS)
}

export type Status = 'ok' | 'expired' | 'expiring' | 'rotate'

export function statusOf(meta: KeyMeta, policy: Policy, now: number): Status {
  if (meta.expiresAt !== undefined && meta.expiresAt <= now) return 'expired'
  if (meta.expiresAt !== undefined && meta.expiresAt - now <= 14 * DAY) return 'expiring'
  if (policy.rotateEveryDays > 0 && now - meta.changedAt > policy.rotateEveryDays * DAY) return 'rotate'
  return 'ok'
}

/** The next reminder to send for a key, or undefined. Stages fire once: 14, 7 and 1 day before expiry, expired, and rotation due. */
export function reminderFor(name: string, meta: KeyMeta, policy: Policy, now: number): { stage: string; text: string } | undefined {
  let stage: string | undefined
  let text = ''
  if (meta.expiresAt !== undefined) {
    const left = meta.expiresAt - now
    if (left <= 0) {
      stage = `expired:${Math.floor(now / DAY)}`
      text = `${name} has expired and is blocked. Replace it in the Secret Vault panel.`
    } else if (left <= DAY) {
      stage = 'expiring:1'
      text = `${name} expires within a day.`
    } else if (left <= 7 * DAY) {
      stage = 'expiring:7'
      text = `${name} expires in under a week.`
    } else if (left <= 14 * DAY) {
      stage = 'expiring:14'
      text = `${name} expires in under two weeks.`
    }
  }
  if (!stage && statusOf(meta, policy, now) === 'rotate') {
    stage = `rotate:${Math.floor(now / (7 * DAY))}`
    text = `${name} has not been changed in over ${policy.rotateEveryDays} days. Consider rotating it.`
  }
  return stage && stage !== meta.reminded ? { stage, text } : undefined
}
