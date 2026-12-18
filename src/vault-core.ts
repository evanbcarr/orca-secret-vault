import type { KeyMeta, AuditEvent, ProjectPolicy } from './model'
import type { VaultDeps } from './vault'

export type Workspace = { projectId?: string | null; project?: string | null; path: string }
export type Response = { ok: true; [key: string]: unknown } | { ok: false; error: string; declined?: boolean }

export const fail = (error: string): Response => ({ ok: false, error })

/** The longest workspace path containing `cwd` decides the project, so worktrees of one repo share it. */
export function projectFor(workspaces: Workspace[], cwd: string): { id: string; name: string } | undefined {
  let best: Workspace | undefined
  for (const w of workspaces) {
    if (!w.projectId) continue
    const inside = cwd === w.path || cwd.startsWith(w.path.endsWith('/') ? w.path : `${w.path}/`)
    if (inside && (!best || w.path.length > best.path.length)) best = w
  }
  return best?.projectId ? { id: best.projectId, name: best.project ?? best.projectId } : undefined
}

export const valueKey = (pid: string, name: string) => `p/${pid}/${name}`
/** Orca's storage and panel answers accept JSON only, and JSON has no `undefined`. Everything stored or sent to the panel goes through this. */
export const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
export const HOUR = 60 * 60 * 1000
/** How long a read of the key store may take while the vault's lock is held. */
export const KEYSTORE_WAIT = 10_000
/** How long a key value copied from the panel stays on the pasteboard. */
export const CLIPBOARD_CLEAR_MS = 30_000
/** The promise's value, or undefined if it takes longer than `ms`. */
export function withinTime<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    work.then((v) => { clearTimeout(timer); resolve(v) }, (e) => { clearTimeout(timer); reject(e) })
  })
}

/** The shortest value that can be hidden reliably in output. */
export const MIN_VALUE = 8
export const APPROVAL_TIMEOUT_NOTE = 'No answer within 60 seconds counts as Deny.'

/** What the pieces of the vault share: storage access, the lock, and in-memory approvals. */
export type Core = {
  deps: VaultDeps
  /** Storage is read-modify-write, so changes run one at a time. Prompts never run inside this lock. */
  serial<T>(fn: () => Promise<T>): Promise<T>
  /** In-memory approvals: they last for this plugin session (or an hour) by design. */
  grants: Grants
  /** The one slot every save dialog (a key caught in chat, a key an agent offers) must hold while it is open, and the pause after it closes. */
  dialog: { busy: boolean; closedAt: number; pause: number }
  readMeta(pid: string): Promise<Record<string, KeyMeta>>
  writeMeta(pid: string, meta: Record<string, KeyMeta>): Promise<void>
  readPolicy(pid: string): Promise<ProjectPolicy>
  audit(pid: string, enabled: boolean, event: Omit<AuditEvent, 'at'>): Promise<void>
}

/**
 * In-memory approvals. A grant is kept under the setting it was given for ('session' or 'hour') and counts only while the key's setting is
 * still that one, so changing a setting (for a key, a project, or Orca's global default) can never leave a longer or stricter-than-asked grant
 * in force.
 */
export type Grants = Map<string, number>
const grantKey = (pid: string, name: string, level: string) => `${pid}/${name}/${level}`
export const hasGrant = (grants: Grants, pid: string, name: string, level: string, now: number): boolean =>
  (level === 'session' || level === 'hour') && (grants.get(grantKey(pid, name, level)) ?? 0) > now
export const setGrant = (grants: Grants, pid: string, name: string, level: string, until: number): void => {
  if (level === 'session' || level === 'hour') grants.set(grantKey(pid, name, level), until)
}
/** Forgets a key's grants, or every grant in a project. */
export const dropGrants = (grants: Grants, pid: string, name?: string): void => {
  const prefix = name === undefined ? `${pid}/` : `${pid}/${name}/`
  for (const key of [...grants.keys()]) if (key.startsWith(prefix)) grants.delete(key)
}
