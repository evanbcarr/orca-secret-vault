import { guardEnabled, isGuardAgent, reconcileGrok, setGuard } from './prompt-guard'
import type { RichPrompt } from './rich-dialog'
import type { TrustResult } from './codex-trust'
import { AGENTS, AGENT_INFO, AUTO_AGENTS, type AgentName } from './agents'
import { stepFor, statusSteps, type Step, type StepResult } from './register'

export type Want = { tool: boolean; guard: boolean }
export type Desired = Partial<Record<AgentName, Want>>
export type AgentState = 'registered' | 'missing' | 'notinstalled' | 'unknown'

export const AGENT_NAME = Object.fromEntries(AGENTS.map((a) => [a, AGENT_INFO[a].label])) as Record<AgentName, string>

export type SetupDeps = {
  home: string
  binDir: string
  mcpPath: string
  run(steps: Step[]): Promise<StepResult[]>
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
  choose(prompt: { title: string; message: string; choices: string[]; timeoutMs?: number; rich?: RichPrompt }): Promise<string | null>
  notify(body: string): Promise<void>
  log(message: string): void
  /** Asks Codex to trust this plugin's own key check, through Codex's own interface. */
  trustCodex(): Promise<TrustResult>
}

const DESIRED = 'setup:desired'
const PROMPTED = 'setup:prompted'

export async function readDesired(deps: Pick<SetupDeps, 'storage'>): Promise<Desired> {
  const v = await deps.storage.get(DESIRED)
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Desired) : {}
}

export async function setDesired(deps: Pick<SetupDeps, 'storage'>, agent: AgentName, change: Partial<Want>): Promise<void> {
  const all = await readDesired(deps)
  all[agent] = { tool: false, guard: false, ...all[agent], ...change }
  await deps.storage.set(DESIRED, all)
}

export async function agentStates(deps: Pick<SetupDeps, 'run'>): Promise<Record<AgentName, AgentState>> {
  const results = await deps.run(statusSteps())
  const out = {} as Record<AgentName, AgentState>
  for (const a of AGENTS) {
    const d = results.find((r) => r.agent === a)?.detail
    out[a] = d === 'registered' || d === 'missing' || d === 'notinstalled' ? d : 'unknown'
  }
  return out
}

/** Brings each agent to what the person wants: the tool registered, the guard in place. Returns what could not be done. */
export async function apply(deps: SetupDeps, desired: Desired, states?: Record<AgentName, AgentState>): Promise<string[]> {
  const known = states ?? (await agentStates(deps))
  const problems: string[] = []
  for (const agent of AGENTS) {
    const want = desired[agent]
    if (!want || known[agent] === 'notinstalled') continue
    if (want.tool && known[agent] === 'missing') {
      const [r] = await deps.run([stepFor(agent, true, deps.mcpPath)])
      deps.log(`setup: ${agent} tool ${r.ok ? 'registered' : `failed: ${r.detail}`}`)
      if (!r.ok) problems.push(`${AGENT_NAME[agent]}: ${r.detail || 'could not add the tool'}`)
    }
    if (want.guard && isGuardAgent(agent) && agent !== 'grok' && !guardEnabled(deps.home, agent)) {
      const r = setGuard(deps.home, agent, true, deps.binDir)
      deps.log(`setup: ${agent} guard ${r.ok ? 'added' : `failed: ${r.error}`}`)
      if (!r.ok) problems.push(`${AGENT_NAME[agent]}: ${r.error}`)
    }
    // Codex ignores a hook it has not trusted, so the key check does nothing there until Codex records trust for it.
    if (want.guard && agent === 'codex' && guardEnabled(deps.home, 'codex')) {
      const t = await deps.trustCodex()
      if (t.ok) {
        if (t.trusted > 0) deps.log(`setup: asked Codex to trust the key check (${t.trusted})`)
      } else {
        deps.log(`setup: Codex trust failed: ${t.error}`)
        problems.push(`Codex: the key check was added but Codex has not trusted it yet (${t.error}). Open Codex and approve it there.`)
      }
    }
  }
  // Grok's own copy of the key check exists only when Claude Code's is not already providing it.
  // Only when a choice for Grok was recorded: a Grok hook installed some other way is not ours to remove.
  if (desired.grok && known.grok !== 'notinstalled') {
    const done = reconcileGrok(deps.home, deps.binDir, desired.grok.guard === true)
    if (!done.ok) problems.push(`${AGENT_NAME.grok}: ${done.error}`)
  }
  return problems
}

/** Everything on, for every agent that is installed. The one-click setup. */
export async function setUpEverything(deps: SetupDeps): Promise<{ agents: AgentName[]; problems: string[] }> {
  const states = await agentStates(deps)
  const agents = AUTO_AGENTS.filter((a) => states[a] !== 'notinstalled')
  for (const a of agents) await setDesired(deps, a, { tool: true, guard: true })
  const problems = await apply(deps, await readDesired(deps), states)
  return { agents, problems }
}

/** Run now and then: puts back anything an update or a rewrite of an agent's config took away. */
export async function heal(deps: SetupDeps): Promise<void> {
  const desired = await readDesired(deps)
  if (Object.keys(desired).length === 0) return
  const problems = await apply(deps, desired)
  if (problems.length) deps.log(`setup: could not repair: ${problems.join('; ')}`)
}

/** The first time the plugin runs with an agent installed, offer the whole setup once. Never asks again. */
export async function firstRun(deps: SetupDeps): Promise<'done' | 'declined' | 'skipped'> {
  if ((await deps.storage.get(PROMPTED)) === true) return 'skipped'
  if (Object.keys(await readDesired(deps)).length > 0) {
    await deps.storage.set(PROMPTED, true)
    return 'skipped'
  }
  const states = await agentStates(deps)
  const agents = AUTO_AGENTS.filter((a) => states[a] !== 'notinstalled' && states[a] !== 'unknown')
  if (agents.length === 0) return 'skipped'
  // Marked before the dialog shows, so a reload while it is open cannot ask a second time.
  await deps.storage.set(PROMPTED, true)
  const answer = await deps.choose({
    title: 'Secret Vault',
    message: `Set up Secret Vault for ${agents.map((a) => AGENT_NAME[a]).join(', ')}?`,
    choices: ['Set up everything', 'Not now'],
    timeoutMs: 600_000,
    rich: {
      heading: 'Set up Secret Vault',
      body: 'Your agents can ask for keys privately, and a key typed into chat is held back before it is sent.',
      items: agents.map((a) => ({
        name: AGENT_NAME[a],
        detail: AGENT_INFO[a].guard ? 'Adds the Secret Vault tool and the key check' : 'Adds the Secret Vault tool',
        ...(a === 'codex' ? { note: 'Marks only its own key check as trusted, through Codex’s own settings' } : {}),
        ...(!AGENT_INFO[a].tested ? { note: 'Untested: built from its documentation, not checked on a real install' } : {})
      })),
      footer: 'You can change any of this later in the Setup tab.'
    }
  })
  if (answer !== 'Set up everything') return 'declined'
  const { problems } = await setUpEverything(deps)
  await deps.notify(
    problems.length
      ? `Set up with problems: ${problems.join('; ')}`
      : `Secret Vault is set up for ${agents.map((a) => AGENT_NAME[a]).join(', ')}. Start a new session in each agent to use it.`
  )
  return 'done'
}
