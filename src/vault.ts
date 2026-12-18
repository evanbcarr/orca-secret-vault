import { randomUUID } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { classify, ENV_NAME, findKeys, scanText, viewOf, type CaughtKey, type FormatView } from './formats'
import { parseKeyText } from './envparse'
import type { RichPrompt } from './rich-dialog'
import { redactSecretLiterals } from './guard'
import {
  DAY, allowed, commandHash, executableOf, formatOf, formatRules, hintOf, pruneAudit, reminderFor, resolvePolicy, statusOf,
  type AuditAction, type AuditEvent, type KeyMeta, type KeyOverride, type Policy, type ProjectPolicy, type Status
} from './model'

export { NAME_PATTERN } from './rules'
import { NAME_PATTERN } from './rules'
import { clientLabel } from './agents'
import { readKeyFile, removeKeyFile, type FileIdentity, type KeyFile } from './keyfile'
import { resolveExecutable, restrictedEnv, safePath } from './runenv'
import { createCapture } from './vault-capture'
import { APPROVAL_TIMEOUT_NOTE, CLIPBOARD_CLEAR_MS, HOUR, KEYSTORE_WAIT, MIN_VALUE, dropGrants, fail, hasGrant, json, projectFor, setGrant, valueKey, withinTime, type Core, type Grants, type Response, type Workspace } from './vault-core'
import { createWeb } from './vault-web'

export { projectFor, type Response, type Workspace }


export type RunOptions = {
  argv?: string[]
  shell?: string
  values: Record<string, string>
  env?: Record<string, string | undefined>
  cwd: string
  harden: boolean
  timeoutMs: number
}

export type VaultDeps = {
  secrets: {
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
  }
  /** Plain JSON storage for metadata, policy and audit. */
  store: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
  }
  workspaces(): Promise<Workspace[]>
  hardenedMasking(): Promise<boolean>
  /** The person's global defaults from Orca's Settings page. */
  defaults(): Promise<Policy>
  /** A private text prompt. Resolves null when the person cancels. */
  ask(prompt: { title: string; message: string }): Promise<string | null>
  /** A visible text prompt for a key's name. Resolves null when the person cancels. */
  askName(prompt: { title: string; message: string }): Promise<string | null>
  /** A list of choices. Resolves null when the person cancels or the prompt times out. */
  choose(prompt: { title: string; message: string; choices: string[]; timeoutMs?: number; rich?: RichPrompt; /** Which choice is the refusal: it is the first button (Return) and Escape. Default: the last. */ declineIndex?: number }): Promise<string | null>
  run(options: RunOptions): Promise<{ code: number; output: string }>
  /** Whether a key caught in a chat message should be offered for saving. The person's setting. */
  saveCaught(): Promise<boolean>
  /** Whether agents may offer to save a key they already have (the person's setting; on by default). */
  agentSave?(): Promise<boolean>
  /** Whether agents may ask to delete a key (the person's setting; on by default). */
  agentDelete?(): Promise<boolean>
  /** Reading and removing a key file. Tests give a stand-in. */
  keyFiles?: { read(path: unknown): KeyFile; remove(real: string, identity: FileIdentity): { ok: true } | { ok: false; error: string } }
  /** A desktop notification. Failures are ignored. */
  notify(body: string): Promise<void>
  /** Told when a key is saved from outside the panel, so the panel can show where it went. */
  saved?(projectId: string, name: string): void
  /** Where progress and failures go. Never given a key, a value or a name that came from one. */
  log?(message: string): void
  /** The system pasteboard. */
  clipboard: { read(): Promise<string>; write(text: string): Promise<void>; clear(): Promise<void> }
  now(): number
  /** The web client. Tests give a fake one. */
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'manual'; signal: AbortSignal }) => Promise<WebResponse>
  /** What is connected to each agent, for `hook_status`. */
  agentSetup?(): Promise<{ agent: string; tool: string; guard: boolean }[]>
}

export type WebResponse = { status: number; statusText: string; headers: { get(name: string): string | null }; body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null }

export type HttpAuth = { type: 'bearer' } | { type: 'header'; header: string } | { type: 'basic'; username: string }

export type Request =
  | { op: 'status' }
  | { op: 'selftest' }
  | { op: 'scan'; text: string; cwd?: string; capture?: boolean; agent?: string }
  | { op: 'ping'; cwd: string; terminal?: string }
  | { op: 'list'; cwd: string; terminal?: string }
  | { op: 'request'; cwd: string; name: string; why?: string; replace?: boolean; agent?: string; terminal?: string }
  | { op: 'inspect'; cwd: string; name: string; agent?: string; terminal?: string }
  | { op: 'save'; cwd: string; name: string; value: string; agent?: string; terminal?: string }
  | { op: 'delete'; cwd: string; name: string; agent?: string; terminal?: string }
  | { op: 'save_file'; cwd: string; name: string; path: string; agent?: string; terminal?: string }
  | {
      op: 'http'
      cwd: string
      name: string
      url: string
      method?: string
      headers?: Record<string, string>
      body?: string
      auth?: HttpAuth
      agent?: string
      terminal?: string
    }
  | {
      op: 'execute'
      cwd: string
      names?: string[]
      argv?: string[]
      shell?: string
      env?: Record<string, string | undefined>
      timeoutMs?: number
      agent?: string
      terminal?: string
    }

export type KeyView = {
  name: string
  createdAt: number
  changedAt: number
  lastUsedAt?: number
  length: number
  hint?: string
  format: FormatView
  expiresAt?: number
  override: KeyOverride
  policy: Policy
  status: Status
  /** Sites this key may be sent to by a web request. */
  hosts: string[]
}
export type ImportResult = { ok: true; saved: string[]; skipped: string[]; ignored: number } | { ok: false; error: string; declined?: boolean }
export type ProjectView = { id: string; name: string; known: boolean; policy: ProjectPolicy; global: Policy; keys: KeyView[] }

const MAX_SHOWN = 1500

/** A command as the owner sees it when approving: arguments with spaces or quotes are quoted, and a line break is made visible. */
function displayCommand(argv: string[] | undefined, shell: string | undefined): string {
  const text = argv?.length ? argv.map((a) => (a === '' || /[\s'"\\$`]/.test(a) ? JSON.stringify(a) : a)).join(' ') : (shell ?? '')
  return text.replace(/\r?\n/g, ' ⏎ ')
}

/** A save was approved for a key as it stood, but the key changed while the dialog was open. */
class ChangedWhileAsking extends Error {}

export function createVault(deps: VaultDeps) {
  // Storage is read-modify-write, so changes run one at a time. Prompts never run inside this lock.
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }

  // In-memory approvals: they last for this plugin session (or an hour) by design.
  const grants: Grants = new Map()

  async function readMeta(pid: string): Promise<Record<string, KeyMeta>> {
    const meta = await deps.store.get(`meta:${pid}`)
    if (meta && typeof meta === 'object') return meta as Record<string, KeyMeta>
    return {}
  }
  const writeMeta = (pid: string, meta: Record<string, KeyMeta>) => deps.store.set(`meta:${pid}`, json(meta))
  const readPolicy = async (pid: string): Promise<ProjectPolicy> => ((await deps.store.get(`policy:${pid}`)) as ProjectPolicy | null) ?? {}

  const effective = async (pid: string, override?: KeyOverride) => resolvePolicy(await readPolicy(pid), override, await deps.defaults())

  async function audit(pid: string, enabled: boolean, event: Omit<AuditEvent, 'at'>) {
    if (!enabled) return
    event = json({ ...event, terminal: typeof event.terminal === 'string' ? event.terminal.slice(0, 80) : undefined })
    await serial(async () => {
      const now = deps.now()
      const events = ((await deps.store.get(`audit:${pid}`)) as AuditEvent[] | null) ?? []
      await deps.store.set(`audit:${pid}`, json(pruneAudit([...events, { at: now, ...event }], now)))
    })
  }

  async function touchProjectName(pid: string, name: string) {
    if ((await deps.store.get(`pname:${pid}`)) !== name) await deps.store.set(`pname:${pid}`, name)
  }

  const core: Core = { deps, serial, grants, dialog: { busy: false, closedAt: -Infinity, pause: 0 }, readMeta, writeMeta, readPolicy, audit }

  /** Writes a value and its record. Shared by the popup path and the paste import. */
  async function storeValue(pid: string, name: string, value: string, agent: string, terminal: string | undefined, outcome = 'saved', expect?: { rev: string | undefined }): Promise<void> {
    const now = deps.now()
    let replaced = false
    let override: KeyOverride | undefined
    const newRev = randomUUID()
    await serial(async () => {
      // An approval was for the old value. A replacement has to be approved again.
      dropGrants(grants, pid, name)
      const meta = await readMeta(pid)
      const prior = meta[name]
      // A save that was approved for a key as it stood is dropped if the key is not that any more: another one was added, or the value changed.
      if (expect && prior?.rev !== expect.rev) throw new ChangedWhileAsking()
      replaced = prior !== undefined
      override = prior?.override
      const expired = prior?.expiresAt !== undefined && prior.expiresAt <= now
      const described = {
        createdAt: prior?.createdAt ?? now,
        changedAt: now,
        lastUsedAt: prior?.lastUsedAt,
        length: value.length,
        hint: hintOf(value),
        hinted: true,
        fmt: classify(value),
        rev: newRev,
        expiresAt: expired ? undefined : prior?.expiresAt,
        override: prior?.override ?? {},
        approvedCommands: [],
        reminded: undefined
      }
      // Step one commits only the new version number and drops every approval. Everything that describes the stored value (its length, shape and
      // expiry) still describes the OLD value until the new one is confirmed written, so a save cut short by a crash neither revives an expired
      // key nor lets an old approval attach to the new value.
      meta[name] = prior ? { ...prior, rev: newRev, approvedCommands: [], hosts: [], reminded: undefined } : described
      await writeMeta(pid, meta)
      try {
        await deps.secrets.set(valueKey(pid, name), value)
      } catch (error) {
        // The key store may have taken the new value before it failed, so no approval from before may count either way: the old record goes
        // back, but with the new version number and no approvals.
        const restored = await readMeta(pid)
        if (prior) restored[name] = { ...structuredClone(prior), rev: newRev, approvedCommands: [], hosts: [], reminded: undefined }
        else delete restored[name]
        await writeMeta(pid, restored)
        throw error
      }
      // Step two: the value is stored, so the record now describes it.
      const done = await readMeta(pid)
      done[name] = described
      await writeMeta(pid, done)
    })
    const policy = await effective(pid, override)
    await audit(pid, policy.audit, { name, action: replaced ? 'replace' : 'request', agent, terminal, outcome })
  }

  /** Shows the private prompt and stores the answer. Shared by agent requests and panel add/replace. */
  async function saveKey(pid: string, projectName: string, name: string, why: string | undefined, replace: boolean, agent: string, terminal?: string): Promise<Response> {
    if (!NAME_PATTERN.test(name ?? '')) return fail('Name must look like OPENAI_API_KEY.')
    const before = (await readMeta(pid))[name]
    if (before && !replace) return { ok: true, name, existed: true }
    const reason = typeof why === 'string' ? redactSecretLiterals(why).slice(0, 200) : ''
    const message = before
      ? `Replace ${name}? The current value is lost.${reason ? `\n\n${reason}` : ''}`
      : `Enter ${name}${reason ? `\n\n${reason}` : ''}`
    const value = await deps.ask({ title: `Secret Vault: ${projectName}`, message })
    if (value === null || value === '') return { ok: false, error: `The person declined to provide ${name}.`, declined: true }
    if (value.length < MIN_VALUE) return fail(`That value is shorter than ${MIN_VALUE} characters, too short to hide reliably in output. Check it and try again.`)
    await storeValue(pid, name, value, agent, terminal)
    return { ok: true, name, existed: false }
  }

  async function execute(pid: string, projectName: string, req: Extract<Request, { op: 'execute' }>): Promise<Response> {
    const agent = req.agent ?? 'unknown'
    const terminal = req.terminal
    const metaAll = await readMeta(pid)
    const projectPolicy = await readPolicy(pid)
    const base = await deps.defaults()
    const names = req.names?.length ? req.names : Object.keys(metaAll)
    if (names.length === 0) return fail(`No keys are saved for ${projectName}. Request one first.`)
    if (!req.argv?.length && !req.shell) return fail('Give a command to run.')
    const now = deps.now()
    let hash = commandHash(req.argv, req.shell)
    const exe = executableOf(req.argv, req.shell)

    const policies = new Map<string, Policy>()
    for (const name of names) {
      const meta = metaAll[name]
      if (!meta) return fail(`${name} is not saved for ${projectName}. Request it first.`)
      const policy = resolvePolicy(projectPolicy, meta.override, base)
      policies.set(name, policy)
      if (meta.expiresAt !== undefined && meta.expiresAt <= now) {
        await audit(pid, policy.audit, { name, action: 'denied', agent, terminal, outcome: 'expired', executable: exe, hash })
        return fail(`${name} is expired; ask the user to replace it.`)
      }
      if (policy.allow !== null) {
        if (!req.argv?.length) {
          await audit(pid, policy.audit, { name, action: 'denied', agent, terminal, outcome: 'shell not allowed', executable: exe, hash })
          return fail(`${name} has a command allowlist, so it can only run as a direct command (argv), not a shell string.`)
        }
        if (!allowed(policy.allow, req.argv)) {
          await audit(pid, policy.audit, { name, action: 'denied', agent, terminal, outcome: 'not on allowlist', executable: exe, hash })
          return fail(`${name} is not allowed for this command. The owner can edit its allowlist in the Secret Vault panel.`)
        }
      }
    }

    // A key with an allowlist, or with approval on, runs in a short fixed environment and as a program found in a system or tool folder. What the
    // person approves, and what an allowlist matched, is then what really runs: the caller's variables cannot change what an approved program does,
    // and a program the caller supplies cannot stand in for it.
    const restricted = [...policies.values()].some((p) => p.allow !== null || p.approval !== 'off')
    let runArgv = req.argv
    let runEnv = req.env
    if (restricted) {
      runEnv = restrictedEnv(req.env, req.cwd)
      if (req.argv?.length) {
        const program = req.argv[0].startsWith('/') ? req.argv[0] : resolveExecutable(req.argv[0], runEnv.PATH ?? safePath(undefined, req.cwd))
        if (!program) return fail(`${req.argv[0]} was not found in a safe place (a system or tool folder). Keys with an allowlist or approval run in a short fixed environment, and may need a rule or command with a full path.`)
        runArgv = [program, ...req.argv.slice(1)]
        hash = commandHash(runArgv, undefined)
      }
    }

    // Approve on use: one prompt covers every key that still needs approval.
    const pending = names.filter((n) => {
      const policy = policies.get(n)!
      if (policy.approval === 'off') return false
      if (req.argv && metaAll[n].approvedCommands.includes(hash)) return false
      // A grant covers a key set to once-per-session or an hour. A key set to ask every time is never satisfied by one.
      return !hasGrant(grants, pid, n, policy.approval, now)
    })
    let approvedWith: string | undefined
    if (pending.length > 0) {
      const levels = pending.map((n) => policies.get(n)!.approval)
      const choices = ['Allow once']
      // With keys on different settings, the shorter grant is the one offered; each key then gets no more than its own setting allows.
      if (levels.every((l) => l === 'session' || l === 'hour')) choices.push(levels.includes('hour') ? 'Allow for 1 hour' : 'Allow for this session')
      if (req.argv) choices.push('Always allow these arguments')
      choices.push('Deny')
      const shown = redactSecretLiterals(displayCommand(runArgv, req.shell))
      if (shown.length > MAX_SHOWN) {
        for (const n of pending) await audit(pid, policies.get(n)!.audit, { name: n, action: 'denied', agent, terminal, outcome: 'too long to approve', executable: exe, hash })
        return fail(`This command is over ${MAX_SHOWN} characters, too long to show in full for approval. Put it in a script file and run that.`)
      }
      const answer = await deps.choose({
        title: `Secret Vault: ${projectName}`,
        message: `${clientLabel(agent)} wants to use ${pending.join(', ')}.\n\nCommand: ${shown}\n\n${req.argv ? 'Always allow remembers these arguments only. A file or program they run can change later.\n\n' : ''}${APPROVAL_TIMEOUT_NOTE}`,
        choices
      })
      if (!answer || answer === 'Deny') {
        for (const n of pending) await audit(pid, policies.get(n)!.audit, { name: n, action: 'denied', agent, terminal, outcome: answer ? 'owner denied' : 'no answer', executable: exe, hash })
        return fail('The owner did not approve this use of the key.')
      }
      approvedWith = answer
    }

    // Everything that decides whether this use is allowed is checked again, and the values are read, in one step under the lock every save
    // also takes. So an answer cannot attach to a key that was replaced after the dialog opened, a changed policy is seen, and the values
    // read are the ones the checks were made against.
    const pendingNames = new Set(pending)
    const taken = await serial(async (): Promise<{ values: Record<string, string>; restrict: boolean } | { error: string }> => {
      const fresh = await readMeta(pid)
      const freshProject = await readPolicy(pid)
      const baseNow = await deps.defaults()
      const t = deps.now()
      const got: Record<string, string> = {}
      let restrict = false
      for (const n of names) {
        const m = fresh[n]
        if (!m) return { error: `${n} was removed. Ask again.` }
        if (m.rev !== metaAll[n].rev) return { error: `${n} was changed while this was waiting, so the approval was not used. Ask again.` }
        if (m.expiresAt !== undefined && m.expiresAt <= t) return { error: `${n} is expired; ask the user to replace it.` }
        const p = resolvePolicy(freshProject, m.override, baseNow)
        if (p.allow !== null && (!req.argv?.length || !allowed(p.allow, req.argv))) return { error: `${n} is no longer allowed for this command.` }
        if (p.allow !== null || p.approval !== 'off') restrict = true
        const granted = hasGrant(grants, pid, n, p.approval, t)
        const approved = pendingNames.has(n) || p.approval === 'off' || (req.argv && m.approvedCommands.includes(hash)) || granted
        if (!approved) return { error: `${n} now needs approval (the setting changed while this ran). Ask again.` }
        const value = await withinTime(deps.secrets.get(valueKey(pid, n)), KEYSTORE_WAIT)
        if (value === undefined) return { error: `The key store did not answer in time while reading ${n}. Try again.` }
        if (value === null) return { error: `${n} is listed but missing from the store.` }
        if (value.length < MIN_VALUE) return { error: `${n} is shorter than ${MIN_VALUE} characters, too short to hide reliably in output. Ask the user to replace it.` }
        got[n] = value
      }
      if (approvedWith) {
        for (const n of pending) {
          // Each key gets no more than its own setting allows: an hour-key keeps an hour even when the answer was "this session".
          const own = resolvePolicy(freshProject, fresh[n].override, baseNow).approval
          const until = approvedWith === 'Allow for this session' ? (own === 'hour' ? t + HOUR : Number.MAX_SAFE_INTEGER) : approvedWith === 'Allow for 1 hour' ? t + HOUR : 0
          if (until) setGrant(grants, pid, n, own, until)
        }
        if (approvedWith === 'Always allow these arguments') {
          for (const n of pending) if (!fresh[n].approvedCommands.includes(hash)) fresh[n].approvedCommands.push(hash)
          await writeMeta(pid, fresh)
        }
      }
      return { values: got, restrict }
    })
    if ('error' in taken) return fail(taken.error)
    const values = taken.values
    for (const n of pending) await audit(pid, policies.get(n)!.audit, { name: n, action: 'approved', agent, terminal, outcome: approvedWith ?? '', executable: exe, hash })

    // A setting turned on while the dialog was open can make this run restricted when it was decided not to be. It is then asked about again.
    if (taken.restrict && !restricted) return fail('An allowlist or approval was turned on while this was waiting, so it was not run. Ask again.')
    const result = await deps.run({
      argv: runArgv,
      shell: req.argv?.length ? undefined : req.shell,
      values,
      env: runEnv,
      cwd: req.cwd,
      harden: await deps.hardenedMasking(),
      timeoutMs: Math.min(Math.max(req.timeoutMs ?? 120_000, 1000), 600_000)
    })
    await serial(async () => {
      const meta = await readMeta(pid)
      for (const n of names) if (meta[n]) meta[n].lastUsedAt = deps.now()
      await writeMeta(pid, meta)
    })
    for (const n of names) await audit(pid, policies.get(n)!.audit, { name: n, action: 'run', agent, terminal, outcome: `exit ${result.code}`, executable: exe, hash })
    return { ok: true, output: result.output, code: result.code }
  }

  const capture = createCapture(core, storeValue)
  const web = createWeb(core)


  // An agent offers a key it already has, or names a file that holds one. The person decides in a dialog. Every save dialog shares one slot,
  // claimed before anything asynchronous, and a pause follows each one.
  const AGENT_SAVE_PAUSE = 10_000
  const MAX_VALUE = 16 * 1024

  /** Text from outside, safe to put in a dialog: no control characters, bounded, the middle cut out when it is long. */
  const shown = (text: string, max = 160) => {
    const plain = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?')
    return plain.length <= max ? plain : `${plain.slice(0, Math.floor(max / 2) - 1)}…${plain.slice(plain.length - Math.floor(max / 2))}`
  }

  async function saveFromAgent(project: { id: string; name: string }, req: Extract<Request, { op: 'save' | 'save_file' }>): Promise<Response> {
    const agent = req.agent ?? 'unknown'
    const slot = core.dialog
    if (slot.busy) return fail('A save dialog is already open. Wait for the person to answer it.')
    if (deps.now() - slot.closedAt < slot.pause) return fail('A save dialog was just shown. Wait a moment before asking again.')
    slot.busy = true
    let opened = false
    try {
      if (deps.agentSave && !(await deps.agentSave())) {
        return fail('Saving a key on the agent’s behalf is turned off in the Secret Vault settings. Ask the person to add it with the plus or paste button in the panel.')
      }
      if (!NAME_PATTERN.test(req.name ?? '')) return fail('Name must look like OPENAI_API_KEY.')

      let value: string
      let fromFile: { real: string; identity: FileIdentity } | undefined
      let loose = false
      const files = deps.keyFiles ?? { read: readKeyFile, remove: removeKeyFile }
      if (req.op === 'save_file') {
        const file = files.read(req.path)
        if (!file.ok) return fail(file.error)
        value = file.text
        fromFile = { real: file.real, identity: file.identity }
        loose = file.looseMode
      } else {
        if (typeof req.value !== 'string') return fail('Give the key’s value.')
        value = req.value
      }
      if (value.length < MIN_VALUE) return fail(`That value is shorter than ${MIN_VALUE} characters, too short to hide reliably in output.`)
      if (value.length > MAX_VALUE) return fail('That value is too long to be a key.')

      const before = (await readMeta(project.id))[req.name]
      const shape = viewOf(classify(value))
      const hint = hintOf(value)
      const detail = `${hint ? `••••••${hint}` : '••••••••'}   ${shape.state === 'valid' && shape.label ? shape.label : 'format not recognized'}   ${value.length} characters`
      const SAVE = before ? 'Replace the saved key' : 'Save to the vault'
      const DELETE = before ? 'Replace and delete the file' : 'Save and delete the file'
      const NO = 'Do not save'
      const who = clientLabel(agent)
      const note = [before ? 'Already saved: saving replaces it' : '', loose ? 'This file can be read by other users on this computer' : ''].filter(Boolean).join('; ')
      const where = fromFile ? shown(fromFile.real) : ''
      const asked = req.op === 'save_file' && typeof req.path === 'string' ? shown(req.path) : ''
      const body = fromFile ? `From the file ${where}${asked && asked !== where ? `\n(asked for as ${asked})` : ''}` : 'This key is already in the conversation. Consider rotating it after saving.'
      opened = true
      const answer = await deps.choose({
        title: `Secret Vault: ${shown(project.name, 60)}`,
        message: `${who} wants to save a key.\n\n${req.name}   ${detail}\n\n${body}${note ? `\n${note}` : ''}\n\nSave it to ${shown(project.name, 60)}?`,
        choices: fromFile ? [SAVE, DELETE, NO] : [SAVE, NO],
        timeoutMs: 120_000,
        rich: { heading: `${who} wants to save a key`, body, items: [{ name: req.name, detail, ...(note ? { note } : {}) }], footer: `Save it to ${shown(project.name, 60)}?` }
      })
      const policy = await effective(project.id, before?.override)
      if (answer !== SAVE && answer !== DELETE) {
        await audit(project.id, policy.audit, { name: req.name, action: 'denied', agent, terminal: req.terminal, outcome: answer ? 'save declined' : 'save not answered' })
        return { ok: false, error: 'The person did not approve saving this key.', declined: true }
      }
      try {
        await storeValue(project.id, req.name, value, agent, req.terminal, fromFile ? 'saved from a file' : 'saved by the agent', { rev: before?.rev })
      } catch (error) {
        if (error instanceof ChangedWhileAsking) return fail(`${req.name} changed while the dialog was open, so nothing was saved. Ask again.`)
        throw error
      }
      deps.saved?.(project.id, req.name)
      let fileDeleted = false
      let fileNote: string | undefined
      if (answer === DELETE && fromFile) {
        const removed = files.remove(fromFile.real, fromFile.identity)
        fileDeleted = removed.ok
        if (!removed.ok) fileNote = removed.error
      }
      return { ok: true, name: req.name, length: value.length, format: shape.state === 'valid' ? shape.label ?? null : null, replaced: before !== undefined, fileDeleted, ...(fileNote ? { fileNote } : {}) }
    } finally {
      slot.busy = false
      if (opened) {
        slot.closedAt = deps.now()
        slot.pause = AGENT_SAVE_PAUSE
      }
    }
  }


  /** Deletes a key's value and record together, under the lock. With `expectRev`, only if the key is still the one that was shown. */
  async function removeKey(pid: string, name: string, agent: string, terminal: string | undefined, expectRev?: { rev: string | undefined }, outcome = 'deleted'): Promise<void> {
    let override: KeyOverride | undefined
    await serial(async () => {
      const meta = await readMeta(pid)
      const prior = meta[name]
      override = prior?.override
      if (expectRev && prior?.rev !== expectRev.rev) throw new ChangedWhileAsking()
      await deps.secrets.delete(valueKey(pid, name))
      delete meta[name]
      await writeMeta(pid, meta)
      dropGrants(grants, pid, name)
    })
    const policy = await effective(pid, override)
    await audit(pid, policy.audit, { name, action: 'delete', agent, terminal, outcome })
  }

  /** An agent asks to delete a key. Only the person can approve, in a dialog where deleting takes a deliberate click. */
  async function deleteFromAgent(project: { id: string; name: string }, req: Extract<Request, { op: 'delete' }>): Promise<Response> {
    const agent = req.agent ?? 'unknown'
    const slot = core.dialog
    if (slot.busy) return fail('A dialog is already open. Wait for the person to answer it.')
    if (deps.now() - slot.closedAt < slot.pause) return fail('A dialog was just shown. Wait a moment before asking again.')
    slot.busy = true
    let opened = false
    try {
      if (deps.agentDelete && !(await deps.agentDelete())) {
        return fail('Deleting a key on the agent’s behalf is turned off in the Secret Vault settings. Ask the person to delete it in the panel.')
      }
      if (!NAME_PATTERN.test(req.name ?? '')) return fail('Name must look like OPENAI_API_KEY.')
      const meta = (await readMeta(project.id))[req.name]
      if (!meta) return fail(`${req.name} is not saved for ${project.name}.`)
      const shape = viewOf(meta.fmt)
      const day = (t: number) => new Date(t).toISOString().slice(0, 10)
      const detail = `${meta.hint ? `••••••${meta.hint}` : '••••••••'}   ${shape.state === 'valid' && shape.label ? shape.label : 'format not recognized'}   ${meta.length} characters`
      const note = `Saved ${day(meta.createdAt)}, ${meta.lastUsedAt ? `last used ${day(meta.lastUsedAt)}` : 'never used'}. This cannot be undone.`
      const who = clientLabel(agent)
      const DELETE = 'Delete the key'
      const NO = 'Do not delete'
      opened = true
      // The refusal comes first and Escape cancels; the macOS alert gives Return to no button then, so deleting takes a deliberate click.
      const answer = await deps.choose({
        title: `Secret Vault: ${shown(project.name, 60)}`,
        message: `${who} wants to delete a key.\n\n${req.name}   ${detail}\n\n${note}\n\nDelete it from ${shown(project.name, 60)}?`,
        choices: [NO, DELETE],
        declineIndex: 0,
        timeoutMs: 120_000,
        rich: { heading: `${who} wants to delete a key`, body: 'The key and its value are removed from the vault.', items: [{ name: req.name, detail, note }], footer: `Delete it from ${shown(project.name, 60)}?`, symbol: 'trash.fill' }
      })
      const policy = await effective(project.id, meta.override)
      if (answer !== DELETE) {
        await audit(project.id, policy.audit, { name: req.name, action: 'denied', agent, terminal: req.terminal, outcome: answer ? 'delete declined' : 'delete not answered' })
        return { ok: false, error: 'The person did not approve deleting this key.', declined: true }
      }
      try {
        await removeKey(project.id, req.name, agent, req.terminal, { rev: meta.rev }, 'deleted at the agent’s request')
      } catch (error) {
        if (error instanceof ChangedWhileAsking) return fail(`${req.name} changed while the dialog was open, so it was not deleted. Ask again.`)
        throw error
      }
      deps.saved?.(project.id, req.name)
      return { ok: true, name: req.name, deleted: true }
    } finally {
      slot.busy = false
      if (opened) {
        slot.closedAt = deps.now()
        slot.pause = AGENT_SAVE_PAUSE
      }
    }
  }

  /** What an agent may ask. There is no read, delete or policy operation here by design. */
  async function handle(req: Request): Promise<Response> {
    if (req?.op === 'status') return web.hookStatus()
    if (req?.op === 'selftest') return web.selftest()
    // Asked by the prompt guard with the text of a chat message. It answers what kinds of key it saw and nothing else.
    if (req?.op === 'scan') {
      if (typeof req.text !== 'string' || req.text.length > 262_144) return fail('Nothing to scan.')
      const found = scanText(req.text).map((f) => ({ id: f.id, label: f.label, state: f.state }))
      let offered = false
      let reason: string | undefined
      if (req.capture === true && found.length > 0) ({ offered, reason } = await capture.offerToSave(req.text, req.cwd, req.agent))
      return { ok: true, found, offered, ...(reason ? { reason } : {}) }
    }
    if (typeof req?.cwd !== 'string' || !req.cwd.startsWith('/')) return fail('cwd must be an absolute path')
    const project = projectFor(await deps.workspaces(), req.cwd)
    if (!project) return fail('This directory is not inside an Orca project, so there is nowhere to keep a key.')
    await touchProjectName(project.id, project.name)
    // A key name is a plain variable name. Anything else, "constructor" for one, is refused here, before anything looks it up in a record.
    const asked = [(req as { name?: unknown }).name, ...(Array.isArray((req as { names?: unknown }).names) ? (req as { names: unknown[] }).names : [])]
    if (asked.some((n) => n !== undefined && !(typeof n === 'string' && NAME_PATTERN.test(n)))) return fail('Name must look like OPENAI_API_KEY.')

    switch (req.op) {
      case 'ping':
        return { ok: true, project: project.name }
      case 'list': {
        const meta = await readMeta(project.id)
        return { ok: true, project: project.name, names: Object.keys(meta).sort() }
      }
      case 'request':
        return saveKey(project.id, project.name, req.name, req.why, req.replace === true, req.agent ?? 'unknown', req.terminal)
      case 'inspect': {
        const meta = (await readMeta(project.id))[req.name]
        if (!meta) return { ok: true, name: req.name, exists: false }
        const value = await deps.secrets.get(valueKey(project.id, req.name))
        const policy = await effective(project.id, meta.override)
        await audit(project.id, policy.audit, { name: req.name, action: 'inspect', agent: req.agent ?? 'unknown', terminal: req.terminal, outcome: 'ok' })
        return {
          ok: true, name: req.name, exists: true, length: meta.length || value?.length || 0,
          format: value ? formatOf(value) : 'missing from the store',
          changedAt: meta.changedAt, expiresAt: meta.expiresAt ?? null,
          status: statusOf(meta, policy, deps.now()),
          approval: policy.approval,
          allow: policy.allow === null ? null : formatRules(policy.allow),
          audit: policy.audit,
          rotateEveryDays: policy.rotateEveryDays,
          lastUsedAt: meta.lastUsedAt ?? null,
          hosts: meta.hosts ?? []
        }
      }
      case 'execute':
        return execute(project.id, project.name, req)
      case 'http':
        return web.http(project.id, project.name, req)
      case 'save':
      case 'save_file':
        return saveFromAgent(project, req)
      case 'delete':
        return deleteFromAgent(project, req)
      default:
        // A tool process started before an update still speaks the old protocol (it asks to `resolve` a key).
        return fail('This Secret Vault tool is out of date with the plugin. Restart this agent session, or reconnect the secret-vault tool, and try again.')
    }
  }

  /** Records from before lengths and hints were kept: read them once from the value. */
  async function backfill(pid: string, meta: Record<string, KeyMeta>) {
    const missing = Object.entries(meta).filter(([, m]) => !m.hinted || m.fmt === undefined)
    if (missing.length === 0) return
    for (const [name, m] of missing) {
      const value = await deps.secrets.get(valueKey(pid, name))
      if (value === null) continue
      m.length = value.length
      m.hint = hintOf(value)
      m.hinted = true
      m.fmt = classify(value)
    }
    await serial(async () => {
      const fresh = await readMeta(pid)
      for (const [name, m] of missing) if (fresh[name] && m.hinted) Object.assign(fresh[name], { length: m.length, hint: m.hint, hinted: true, fmt: m.fmt })
      await writeMeta(pid, fresh)
    })
  }

  /** Operations for the Orca panel only. They are never reachable from the socket. */
  const admin = {
    async overview(): Promise<ProjectView[]> {
      const now = deps.now()
      const base = await deps.defaults()
      const known = new Map<string, string>()
      for (const w of await deps.workspaces()) if (w.projectId) known.set(w.projectId, w.project ?? w.projectId)
      const ids = new Set<string>(known.keys())
      for (const key of await deps.store.keys()) {
        const m = /^meta:(.+)$/.exec(key)
        if (m) ids.add(m[1])
      }
      const views: ProjectView[] = []
      for (const id of ids) {
        const meta = await readMeta(id)
        await backfill(id, meta)
        const policy = await readPolicy(id)
        const name = known.get(id) ?? ((await deps.store.get(`pname:${id}`)) as string | null) ?? id
        if (!known.has(id) && Object.keys(meta).length === 0) continue
        views.push({
          id, name, known: known.has(id), policy, global: base,
          keys: Object.entries(meta).sort(([a], [b]) => a.localeCompare(b)).map(([n, m]) => {
            const p = resolvePolicy(policy, m.override, base)
            return { name: n, createdAt: m.createdAt, changedAt: m.changedAt, lastUsedAt: m.lastUsedAt, length: m.length, hint: m.hint, format: viewOf(m.fmt), expiresAt: m.expiresAt, override: m.override, policy: p, status: statusOf(m, p, now), hosts: m.hosts ?? [] }
          })
        })
      }
      return json(views.sort((a, b) => Number(b.known) - Number(a.known) || a.name.localeCompare(b.name)))
    },
    setProjectPolicy: (pid: string, policy: ProjectPolicy) => serial(() => {
      dropGrants(grants, pid)
      return deps.store.set(`policy:${pid}`, json(policy))
    }),
    setKeyOverride: (pid: string, name: string, override: KeyOverride) =>
      serial(async () => {
        const meta = await readMeta(pid)
        if (!meta[name]) throw new Error(`${name} is not saved`)
        meta[name].override = override
        dropGrants(grants, pid, name)
        await writeMeta(pid, meta)
      }),
    setKeyHosts: (pid: string, name: string, hosts: string[]) =>
      serial(async () => {
        const meta = await readMeta(pid)
        if (!meta[name]) throw new Error(`${name} is not saved`)
        meta[name].hosts = hosts
        await writeMeta(pid, meta)
      }),
    setExpiry: (pid: string, name: string, expiresAt: number | null) =>
      serial(async () => {
        const meta = await readMeta(pid)
        if (!meta[name]) throw new Error(`${name} is not saved`)
        meta[name].expiresAt = expiresAt ?? undefined
        meta[name].reminded = undefined
        await writeMeta(pid, meta)
      }),
    async save(pid: string, projectName: string, name: string, replace: boolean): Promise<Response> {
      return saveKey(pid, projectName, name, undefined, replace, 'panel')
    },
    /** The plus button: a name dialog, then the private value popup. Two native dialogs, so the cursor is already in each. */
    async create(pid: string, projectName: string): Promise<Response> {
      const typed = await deps.askName({ title: `Secret Vault: ${projectName}`, message: 'Name of the key, for example OPENAI_API_KEY' })
      if (typed === null || typed.trim() === '') return { ok: false, error: 'Cancelled.', declined: true }
      const name = typed.trim().toUpperCase().replace(/[\s-]+/g, '_')
      return saveKey(pid, projectName, name, undefined, false, 'panel')
    },
    /** The paste button: reads the clipboard, shows what it found with masked endings, and saves after one confirmation. */
    async importKeys(pid: string, projectName: string): Promise<ImportResult> {
      let source: 'clipboard' | 'typed' = 'clipboard'
      let text = ''
      try {
        text = await deps.clipboard.read()
      } catch {
        text = ''
      }
      let parsed = parseKeyText(text)
      if (parsed.entries.length === 0) {
        const typed = await deps.ask({ title: `Secret Vault: ${projectName}`, message: 'The clipboard has no key to import.\n\nPaste NAME and value on one line, then press Enter.' })
        if (typed === null || typed === '') return { ok: false, error: 'Cancelled.', declined: true }
        source = 'typed'
        parsed = parseKeyText(typed)
      }
      if (parsed.entries.length === 0) return { ok: false, error: `Nothing to import: ${parsed.problems[0]?.reason ?? 'no name and value found'}.` }

      const meta = await readMeta(pid)
      const short = parsed.entries.filter((e) => e.value.length < MIN_VALUE).map((e) => e.name)
      const fresh = parsed.entries.filter((e) => !meta[e.name] && e.value.length >= MIN_VALUE)
      const existing = parsed.entries.filter((e) => meta[e.name]).map((e) => e.name)
      if (fresh.length === 0) return { ok: false, error: short.length ? `${short.join(', ')} ${short.length === 1 ? 'is' : 'are'} shorter than ${MIN_VALUE} characters, too short to hide reliably, so nothing was saved.` : `${existing.join(', ')} ${existing.length === 1 ? 'is' : 'are'} already saved. Use the replace icon to change a value.` }

      const maskOf = (v: string) => { const h = hintOf(v); return h ? `••••••${h}` : '••••••••' }
      const shown = fresh.slice(0, 12).map((e) => {
        const v = viewOf(classify(e.value))
        return `${e.name}   ${maskOf(e.value)}${v.state === 'valid' && v.label ? `   (${v.label})` : ''}`
      })
      const suggestions = fresh.filter((e) => e.suggested)
      const notes = [
        fresh.length > shown.length ? `…and ${fresh.length - shown.length} more` : '',
        existing.length ? `Already saved, skipped: ${existing.join(', ')}` : '',
        short.length ? `Too short to save (under ${MIN_VALUE} characters): ${short.join(', ')}` : '',
        parsed.problems.length ? `${parsed.problems.length} line(s) ignored` : '',
        suggestions.length ? `Usual names: ${suggestions.map((e) => `${e.name} is usually ${e.suggested}`).join('; ')}` : ''
      ].filter(Boolean)
      const clearable = source === 'clipboard'
      const choices = [...(clearable ? ['Save and clear the clipboard'] : []), 'Save']
      if (suggestions.length) choices.push(...(clearable ? ['Save with the usual names and clear the clipboard'] : []), 'Save with the usual names')
      choices.push('Cancel')
      const answer = await deps.choose({
        title: `Secret Vault: ${projectName}`,
        message: `Save ${fresh.length} key${fresh.length === 1 ? '' : 's'} to ${projectName}?\n\n${shown.join('\n')}${notes.length ? `\n\n${notes.join('\n')}` : ''}`,
        choices
      })
      if (!answer || answer === 'Cancel') return { ok: false, error: 'Cancelled.', declined: true }

      const useUsual = answer.includes('usual names')
      const saved: string[] = []
      const skipped = [...existing]
      for (const e of fresh) {
        const name = useUsual && e.suggested ? e.suggested : e.name
        if (meta[name] || saved.includes(name)) {
          skipped.push(name)
          continue
        }
        await storeValue(pid, name, e.value, 'panel', undefined, 'imported')
        saved.push(name)
      }
      if (answer.includes('clear the clipboard') && source === 'clipboard') await deps.clipboard.clear()
      return { ok: true, saved, skipped, ignored: parsed.problems.length }
    },
    remove: (pid: string, name: string) => removeKey(pid, name, 'panel', undefined),
    /** The names saved in a project, for the panel's copy button. Never values. */
    names: async (pid: string): Promise<string[]> => Object.keys(await readMeta(pid)),
    /**
     * The panel's copy button in "key value" mode. The value goes straight to the pasteboard and is never returned to the panel. It is
     * removed again after `CLIPBOARD_CLEAR_MS`, but only if the pasteboard still holds it, so something the user copied since stays.
     */
    async copyValue(pid: string, name: string): Promise<{ ok: true } | { ok: false; error: string }> {
      const meta = await readMeta(pid)
      if (!meta[name]) return { ok: false, error: 'That key is not saved.' }
      let value: string | null | undefined
      try {
        value = await withinTime(deps.secrets.get(valueKey(pid, name)), KEYSTORE_WAIT)
      } catch {
        return { ok: false, error: `Orca could not read the saved value of ${name}. Replace it with the pencil button.` }
      }
      if (value == null) return { ok: false, error: 'That key has no stored value.' }
      await deps.clipboard.write(value)
      await audit(pid, (await effective(pid, meta[name].override)).audit, { name, action: 'copy', agent: 'panel', outcome: 'copied' })
      const timer = setTimeout(() => {
        deps.clipboard.read().then((now) => (now === value ? deps.clipboard.clear() : undefined)).catch(() => undefined)
      }, CLIPBOARD_CLEAR_MS)
      timer.unref?.()
      return { ok: true }
    },
    audit: async (pid: string): Promise<AuditEvent[]> => json((((await deps.store.get(`audit:${pid}`)) as AuditEvent[] | null) ?? []).slice().reverse()),
    /** Moves every record of an orphaned project to another project id. The owner chooses; ids are never matched by path. */
    async rebind(from: string, to: string): Promise<number> {
      // The whole move is one step under the lock, so a save that lands in the middle cannot be overwritten by stale records.
      return serial(async () => {
        const meta = await readMeta(from)
        const target = await readMeta(to)
        const moved: string[] = []
        for (const [name, m] of Object.entries(meta)) {
          if (target[name]) {
            // Already copied by a move that was cut short: the same value in both places means it is finished here, so the old copy goes.
            const copied = await deps.secrets.get(valueKey(to, name))
            const security = (r: { override?: unknown; expiresAt?: unknown; approvedCommands?: unknown }) => JSON.stringify([r.override, r.expiresAt, r.approvedCommands])
            const sameRecord = m.rev !== undefined && m.rev === target[name].rev && security(m) === security(target[name])
            if (sameRecord && copied !== null && copied === (await deps.secrets.get(valueKey(from, name)))) {
              delete meta[name]
              moved.push(name)
            }
            continue
          }
          const value = await deps.secrets.get(valueKey(from, name))
          if (value === null) continue
          await deps.secrets.set(valueKey(to, name), value)
          target[name] = m
          delete meta[name]
          moved.push(name)
        }
        // Records first, then the old values: a crash in between leaves a copy in both places, never a record without a value.
        await writeMeta(to, target)
        await writeMeta(from, meta)
        for (const name of moved) await deps.secrets.delete(valueKey(from, name))
        return moved.length
      })
    },
    /** Reminders that are due now; each stage is returned once. */
    async reminders(): Promise<{ id: string; text: string }[]> {
      const now = deps.now()
      const base = await deps.defaults()
      const due: { id: string; text: string }[] = []
      for (const key of await deps.store.keys()) {
        const m = /^meta:(.+)$/.exec(key)
        if (!m) continue
        const pid = m[1]
        const projectPolicy = await readPolicy(pid)
        await serial(async () => {
          const meta = await readMeta(pid)
          let changed = false
          for (const [name, k] of Object.entries(meta)) {
            const r = reminderFor(name, k, resolvePolicy(projectPolicy, k.override, base), now)
            if (r) {
              k.reminded = r.stage
              due.push({ id: `${pid}/${name}`, text: r.text })
              changed = true
            }
          }
          if (changed) await writeMeta(pid, meta)
        })
      }
      return due
    }
  }

  return { handle, admin, DAY, /** Resolves when no save dialog is pending. For tests. */ idle: capture.idle }
}

/** One JSON request per line in, one JSON response per line out. */
export function listen(
  socketPath: string,
  handle: (req: Request) => Promise<Response>,
  log: (message: string) => void
): Promise<Server> {
  const folder = dirname(socketPath)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  // mkdir leaves a folder that already exists as it was, so make sure no one else can reach the socket through it.
  if (statSync(folder).uid === process.getuid?.()) chmodSync(folder, 0o700)
  rmSync(socketPath, { force: true })
  const server = createServer((socket: Socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > 1024 * 1024) return socket.destroy()
      const end = buffer.indexOf('\n')
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = ''
      void (async () => {
        let response: Response
        try {
          response = await handle(JSON.parse(line) as Request)
        } catch (error) {
          log(`request failed: ${error instanceof Error ? error.message : String(error)}`)
          response = fail('Secret Vault failed to handle that request.')
        }
        socket.end(`${JSON.stringify(response)}\n`)
      })()
    })
    socket.on('error', () => {})
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600)
      resolve(server)
    })
  })
}
