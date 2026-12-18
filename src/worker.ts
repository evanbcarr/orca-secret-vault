import { chmodSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { clipboard } from './clipboard'
import { trustOurCodexHook } from './codex-trust'
import { AGENTS } from './agents'
import { memoAsync } from './memo'
import { agentStates, firstRun, heal, readDesired, setDesired, setUpEverything, type SetupDeps } from './autosetup'
import { runCommand } from './exec'
import { checkToolCall } from './guard'
import { install, uninstall } from './instructions'
import { openPanel } from './open'
import { disableClaudeGuard, effectiveGuard, guardCommand, guardEnabled, GUARD_AGENTS, isGuardAgent, reconcileGrok, setGuard } from './prompt-guard'
import { askHidden, askText, chooseOne, setDialogLog } from './prompt'
import './protocol'
import { addSteps, isAgent, removeSteps, runSteps, statusSteps, stepFor, type AgentName } from './register'
import { createService } from './serve'
import { createVault, type Request, type Workspace } from './vault'

const HOME = join(homedir(), '.orca-secret')
const BIN = join(HOME, 'bin')
const SOCKET = join(HOME, 'sock')
const DAILY = 24 * 60 * 60 * 1000

let service: ReturnType<typeof createService> | undefined
let timer: ReturnType<typeof setInterval> | undefined
let watchdog: ReturnType<typeof setInterval> | undefined

/** Copies the CLI and MCP server next to the socket so agents have a stable path to call. */
function installBinaries(): string[] {
  const from = fileURLToPath(new URL('../bin/', import.meta.url))
  mkdirSync(BIN, { recursive: true, mode: 0o700 })
  const copied: string[] = []
  for (const file of readdirSync(from)) {
    copyFileSync(join(from, file), join(BIN, file))
    chmodSync(join(BIN, file), 0o755)
    copied.push(file)
  }
  return copied
}

function socketRoundTrip(request: object): Promise<{ ok: boolean; [k: string]: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = connect(SOCKET)
    let data = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk) => (data += chunk))
    socket.on('error', reject)
    socket.on('close', () => {
      try {
        resolve(JSON.parse(data))
      } catch (error) {
        reject(error)
      }
    })
  })
}

/**
 * True only inside Orca's own plugin host. `orca plugin check` and the test kit start this worker in a plain node process against a
 * pretend Orca, with empty storage. There it must not open dialogs, take over the real socket, copy files or edit any agent's config:
 * it did all of that once, and a person got six pop-ups. Handlers still register, so a panel can be rendered and checked.
 */
export function inRealHost(argv: readonly string[] = process.argv): boolean {
  return argv.some((a) => a.includes('plugin-host-entry'))
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const live = inRealHost()
  setDialogLog((message) => orca.log(`[secret-vault] dialog: ${message}`))
  const log = (message: string) => orca.log(`[secret-vault] ${message}`)

  const vault = createVault({
    secrets: orca.secrets,
    store: {
      get: (key) => orca.storage.get(key),
      set: (key, value) => orca.storage.set(key, value as never),
      delete: (key) => orca.storage.delete(key),
      keys: () => orca.storage.keys()
    },
    workspaces: async () => {
      const { workspaces } = await orca.host.call('workspace.list')
      return workspaces as Workspace[]
    },
    hardenedMasking: async () => (await orca.settings.get()).hardenedMasking !== false,
    defaults: async () => {
      const s = await orca.settings.get()
      const approval = ['off', 'every', 'session', 'hour'].includes(String(s.defaultApproval)) ? (s.defaultApproval as 'off' | 'every' | 'session' | 'hour') : 'off'
      const days = typeof s.defaultRotateDays === 'number' && Number.isInteger(s.defaultRotateDays) && s.defaultRotateDays >= 0 ? s.defaultRotateDays : 90
      return { audit: s.defaultAudit !== false, approval, allow: null, rotateEveryDays: days }
    },
    ask: askHidden,
    askName: askText,
    choose: chooseOne,
    run: runCommand,
    clipboard,
    log,
    saved: (projectId, name) => { try { orca.panels.post('vault.saved', { projectId, name }) } catch { /* no panel is open */ } },
    saveCaught: async () => (await orca.settings.get()).guardSaveToVault !== false,
    agentSave: async () => (await orca.settings.get()).agentSaveKeys !== false,
    agentDelete: async () => (await orca.settings.get()).agentDeleteKeys !== false,
    notify: async (body) => { try { await orca.host.call('notifications.show', { title: 'Secret Vault', body }) } catch { /* a missed notification is not worth failing the save */ } },
    now: () => Date.now(),
    agentSetup: async () => {
      const states = await agentStates(setupDeps)
      return AGENTS.map((a) => ({ agent: a, tool: states[a], guard: isGuardAgent(a) && effectiveGuard(homedir(), a) }))
    }
  })

  /** A badge on the status bar when any key needs attention. */
  async function refreshBadge() {
    try {
      const projects = await vault.admin.overview()
      const attention = projects.flatMap((p) => p.keys).filter((k) => k.status !== 'ok').length
      await orca.host.call('statusBar.update', { id: 'vault', text: attention ? `🔑 Keys ${attention}` : '🔑 Keys', tone: attention ? 'warning' : 'neutral' })
    } catch (error) {
      log(`badge failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const setupDeps: SetupDeps = {
    home: homedir(),
    binDir: BIN,
    mcpPath: join(BIN, 'orca-secret-mcp'),
    run: runSteps,
    storage: { get: (k) => orca.storage.get(k), set: (k, v) => orca.storage.set(k, v as never) },
    choose: chooseOne,
    trustCodex: () => trustOurCodexHook({ cwd: homedir(), hookCommand: guardCommand(BIN) }),
    notify: async (body) => { try { await orca.host.call('notifications.show', { title: 'Secret Vault', body }) } catch { /* ignore */ } },
    log
  }

  /** The first time, offer the whole setup once; every time after, put back anything an agent update or rewrite removed. */
  async function autoSetup() {
    try {
      const first = await firstRun(setupDeps)
      if (first === 'skipped') await heal(setupDeps)
    } catch (error) {
      log(`setup check failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function remind() {
    try {
      for (const r of await vault.admin.reminders()) await orca.host.call('notifications.show', { title: 'Secret Vault', body: r.text })
    } catch (error) {
      log(`reminders failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    await refreshBadge()
  }

  if (!live) log('not running inside Orca: no socket, no setup, no dialogs')
  if (live) try {
    const copied = installBinaries()
    service = createService(SOCKET, (req: Request) => vault.handle(req), log)
    await service.start()
    watchdog = setInterval(() => void service?.repair().catch((error) => log(`could not repair the socket: ${error instanceof Error ? error.message : String(error)}`)), 5000)
    log(`ready: socket ${SOCKET}, installed ${copied.join(', ')}`)
  } catch (error) {
    log(`could not start: ${error instanceof Error ? error.stack : String(error)}`)
  }

  void remind()
  if (live) {
    timer = setInterval(() => { void remind(); void autoSetup() }, DAILY)
    setTimeout(() => void autoSetup(), 4000)
  }

  // Panel operations. Each one is reachable only from this plugin's own panel.
  const after = async <T>(work: Promise<T>): Promise<T> => {
    const result = await work
    void refreshBadge()
    return result
  }
  orca.panels.handle('vault.overview', () => vault.admin.overview())
  orca.panels.handle('vault.setProjectPolicy', async ({ projectId, policy }) => (await after(vault.admin.setProjectPolicy(projectId, policy)), { ok: true as const }))
  orca.panels.handle('vault.setKeyOverride', async ({ projectId, name, override }) => (await after(vault.admin.setKeyOverride(projectId, name, override)), { ok: true as const }))
  orca.panels.handle('vault.setKeyHosts', async ({ projectId, name, hosts }) => (await after(vault.admin.setKeyHosts(projectId, name, hosts.filter((h) => typeof h === 'string').slice(0, 50))), { ok: true as const }))
  orca.panels.handle('vault.setExpiry', async ({ projectId, name, expiresAt }) => (await after(vault.admin.setExpiry(projectId, name, expiresAt)), { ok: true as const }))
  orca.panels.handle('vault.save', async ({ projectId, projectName, name, replace }) => {
    const r = await after(vault.admin.save(projectId, projectName, name, replace))
    return r.ok ? { ok: true, existed: r.existed === true } : { ok: false, error: r.error, declined: r.declined === true }
  })
  orca.panels.handle('vault.create', async ({ projectId, projectName }) => {
    const r = await after(vault.admin.create(projectId, projectName))
    return r.ok ? { ok: true, existed: r.existed === true } : { ok: false, error: r.error, declined: r.declined === true }
  })
  orca.panels.handle('vault.import', ({ projectId, projectName }) => after(vault.admin.importKeys(projectId, projectName)))
  // Orca gives a panel no clipboard, so the worker copies for it: a saved key's name, or, when the "Copy button copies" setting says so, its
  // value. The value goes to the pasteboard and is never sent back to the panel.
  orca.panels.handle('vault.copy', async ({ projectId, name }) => {
    if (!(await vault.admin.names(projectId)).includes(name)) return { ok: false as const, error: 'That key is not saved.' }
    const what = (await orca.settings.get()).copyButton === 'value' ? ('value' as const) : ('name' as const)
    try {
      if (what === 'value') {
        const r = await vault.admin.copyValue(projectId, name)
        return r.ok ? { ok: true as const, what } : { ok: false as const, error: r.error }
      }
      await clipboard.write(name)
      return { ok: true as const, what }
    } catch (error) {
      return { ok: false as const, error: `The clipboard could not be written (${error instanceof Error ? error.message.slice(0, 100) : 'unknown error'}).` }
    }
  })
  orca.panels.handle('vault.remove', async ({ projectId, name }) => (await after(vault.admin.remove(projectId, name)), { ok: true as const }))
  // The selector follows the workspace in focus. The newest project is kept so a panel that opens later starts on it.
  let focusedProject: string | null = null
  const follow = async (workspaceId: string | undefined) => {
    if (!workspaceId) return
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      const projectId = workspaces.find((w) => w.id === workspaceId)?.projectId
      if (!projectId || projectId === focusedProject) return
      focusedProject = projectId
      try { orca.panels.post('vault.focus', { projectId }) } catch { /* no panel is open */ }
    } catch (error) {
      log(`focus: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (live) orca.events.on('workspace.changed', ({ context }) => follow(context?.workspaceId))
  orca.panels.handle('vault.current', () => ({ projectId: focusedProject }))
  orca.panels.handle('vault.audit', ({ projectId }) => vault.admin.audit(projectId))
  orca.panels.handle('vault.rebind', async ({ from, to }) => ({ moved: await after(vault.admin.rebind(from, to)) }))
  // The agent check is slow and rarely changes, so it is shared between the two panel calls that need it and kept for a short while.
  const agentChecks = memoAsync(() => runSteps(statusSteps()), 20_000)
  orca.panels.handle('setup.status', async () => {
    const results = await agentChecks.get()
    return results.map((r) => ({ agent: r.agent, state: (['registered', 'missing', 'notinstalled'].includes(r.detail) ? r.detail : 'unknown') as 'registered' | 'missing' | 'notinstalled' | 'unknown' }))
  })
  orca.panels.handle('guard.status', () => Object.fromEntries(GUARD_AGENTS.map((a) => [a, effectiveGuard(homedir(), a)])))
  orca.panels.handle('guard.set', async ({ agent, enabled }) => {
    if (!isGuardAgent(agent)) return { ok: false, error: `The prompt guard does not support ${String(agent).slice(0, 20)} yet.` }
    const on = enabled === true
    if (agent === 'grok') {
      // Grok also reads Claude Code's hooks (see reconcileGrok), so its switch can only add a copy of its own when Claude Code's is off.
      const done = reconcileGrok(homedir(), BIN, on)
      if (!done.ok) return done
      await setDesired(setupDeps, 'grok', { guard: on })
      if (!on && guardEnabled(homedir(), 'claude')) {
        return { ok: false, error: 'Grok also reads Claude Code’s key check, which is on, so keys typed into Grok are still held back. Turn off Claude Code’s key check to stop it in Grok too.' }
      }
      return { ok: true }
    }
    const r = agent === 'claude' && !on
      ? disableClaudeGuard(homedir(), BIN, (await readDesired(setupDeps)).grok?.guard === true)
      : setGuard(homedir(), agent, on, BIN)
    if (!r.ok) return r
    // Codex ignores a hook it has not trusted. A switch that says "on" while Codex ignores the hook would be wrong, so it is trusted now, or undone.
    if (agent === 'codex' && on) {
      const t = await trustOurCodexHook({ cwd: homedir(), hookCommand: guardCommand(BIN) })
      if (!t.ok) {
        setGuard(homedir(), agent, false, BIN)
        return { ok: false, error: `Codex has not trusted the key check (${t.error}), so it was not turned on. Try again, or approve it in Codex.` }
      }
    }
    await setDesired(setupDeps, agent, { guard: on })
    if (agent === 'claude') {
      const grok = (await readDesired(setupDeps)).grok
      if (grok) {
        const done = reconcileGrok(homedir(), BIN, grok.guard === true)
        if (!done.ok) return done
      }
    }
    return r
  })
  orca.panels.handle('setup.set', async ({ agent, enabled }) => {
    if (!isAgent(agent)) throw new Error(`Unknown agent ${String(agent).slice(0, 20)}`)
    const [result] = await runSteps([stepFor(agent, enabled === true, join(BIN, 'orca-secret-mcp'))])
    agentChecks.clear()
    if (result.ok) await setDesired(setupDeps, agent as AgentName, { tool: enabled === true })
    return result
  })
  orca.panels.handle('setup.all', async () => { const r = await setUpEverything(setupDeps); agentChecks.clear(); return { agents: r.agents as string[], problems: r.problems } })
  orca.panels.handle('setup.state', async () => {
    const states = await agentStates({ run: () => agentChecks.get() })
    const desired = await readDesired(setupDeps)
    return {
      installed: Object.fromEntries(Object.entries(states).map(([a, st]) => [a, st !== 'notinstalled'])),
      desired: Object.fromEntries(Object.entries(desired).map(([a, w]) => [a, { tool: w?.tool === true, guard: w?.guard === true }]))
    }
  })

  orca.hooks.on('agent.tool.before', (event) => {
    const reason = checkToolCall(event.tool, event.input)
    if (reason) {
      log(`denied ${event.agent} ${event.tool}`)
      return { deny: reason }
    }
  })

  orca.commands.register('open-panel', async () => {
    try {
      await openPanel()
    } catch (error) {
      log(`could not open the panel: ${error instanceof Error ? error.message : String(error)}`)
      return 'Could not open the panel. Open Secret Vault from the right sidebar instead.'
    }
  })

  orca.commands.register('selfcheck', async () => {
    const report: string[] = []
    const note = (label: string, value: unknown) => report.push(`${label}: ${String(value)}`)
    try {
      note('api', `${orca.api.major}.${orca.api.minor}`)
      note('secrets.protection', (await orca.host.call('secrets.protection')).status)
      const { workspaces } = await orca.host.call('workspace.list')
      note('workspaces', workspaces.length)
      const cwd = workspaces.find((w) => w.projectId)?.path
      note('socket listening', Boolean(service?.listening))
      if (cwd) {
        const ping = await socketRoundTrip({ op: 'ping', cwd })
        note('ping', ping.ok ? `project ${String(ping.project)}` : String(ping.error))
      }
      const projects = await vault.admin.overview()
      note('keys', projects.reduce((n, p) => n + p.keys.length, 0))
    } catch (error) {
      note('FAILED', error instanceof Error ? error.message : String(error))
    }
    log(`self-check\n${report.join('\n')}`)
    return report.join('\n')
  })

  orca.commands.register('install-instructions', () => `Updated:\n${install(homedir(), 'mcp').join('\n')}`)
  orca.commands.register('remove-instructions', () => `Removed from:\n${uninstall(homedir()).join('\n') || '(nothing to remove)'}`)
  orca.commands.register('register-mcp', async () => (await runSteps(addSteps(join(BIN, 'orca-secret-mcp')))).map((r) => `${r.agent}: ${r.ok ? 'ok' : 'FAILED'} ${r.detail}`).join('\n'))
  orca.commands.register('unregister-mcp', async () => (await runSteps(removeSteps())).map((r) => `${r.agent}: ${r.ok ? 'ok' : 'FAILED'} ${r.detail}`).join('\n'))
}

export async function deactivate(): Promise<void> {
  if (timer) clearInterval(timer)
  if (watchdog) clearInterval(watchdog)
  timer = undefined
  watchdog = undefined
  await service?.stop()
  service = undefined
}
