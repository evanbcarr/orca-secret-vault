import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { AGENTS, AGENT_INFO, AUTO_AGENTS, type AgentName } from './agents'

export const SERVER_NAME = 'secret-vault'

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export type StepResult = { agent: string; ok: boolean; detail: string }
export type Step = { agent: string; command: string; /** Done in this process instead of a shell command. */ run?: () => StepResult | Promise<StepResult> }

export { AGENTS, isAgent, type AgentName } from './agents'

/** Cursor has no `mcp add`: its servers live in ~/.cursor/mcp.json, which is edited here, keeping everything else in it. */
function cursorFile(): string {
  return join(homedir(), '.cursor', 'mcp.json')
}

function editCursor(change: (servers: Record<string, unknown>) => void, agent: string): StepResult {
  const path = cursorFile()
  let file: { mcpServers?: Record<string, unknown> } = {}
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      file = parsed
    } catch {
      return { agent, ok: false, detail: `${path} is not valid JSON, so it was left alone.` }
    }
    if (!existsSync(`${path}.secret-vault.bak`)) copyFileSync(path, `${path}.secret-vault.bak`)
  }
  const servers = (file.mcpServers && typeof file.mcpServers === 'object' ? file.mcpServers : {}) as Record<string, unknown>
  change(servers)
  file.mcpServers = servers
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.secret-vault.tmp`
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`)
  renameSync(temp, path)
  return { agent, ok: true, detail: '' }
}

const cursorRegistered = (): boolean => {
  try {
    return SERVER_NAME in (JSON.parse(readFileSync(cursorFile(), 'utf8')).mcpServers ?? {})
  } catch {
    return false
  }
}

/** Each agent's own `mcp add` or `mcp remove`, run through the login shell because Orca's PATH lacks nvm. ~/.local/bin goes first so `claude` is the build Orca launches, not an older Homebrew one. */
export function stepFor(agent: AgentName, enabled: boolean, mcpPath: string): Step {
  if (agent === 'cursor') {
    return {
      agent,
      command: `edit ${cursorFile()}`,
      run: () => enabled && !existsSync(join(homedir(), '.cursor')) ? { agent, ok: false, detail: 'Cursor is not installed.' } : editCursor((servers) => { if (enabled) servers[SERVER_NAME] = { command: 'node', args: [mcpPath] }; else delete servers[SERVER_NAME] }, agent)
    }
  }
  const p = quote(mcpPath)
  const add: Record<Exclude<AgentName, 'cursor'>, string> = {
    claude: `claude mcp add --scope user ${SERVER_NAME} -- node ${p}`,
    codex: `codex mcp add ${SERVER_NAME} -- node ${p}`,
    grok: `grok mcp add --scope user ${SERVER_NAME} node -- ${p}`,
    gemini: `gemini mcp add -s user ${SERVER_NAME} node ${p}`,
    qwen: `qwen mcp add ${SERVER_NAME} node ${p}`,
    copilot: `copilot mcp add ${SERVER_NAME} -- node ${p}`,
    droid: `droid mcp add ${SERVER_NAME} ${quote(`node ${p}`)}`,
    kimi: `kimi mcp add --transport stdio ${SERVER_NAME} -- node ${p}`
  }
  const remove: Record<Exclude<AgentName, 'cursor'>, string> = {
    claude: `claude mcp remove --scope user ${SERVER_NAME}`,
    codex: `codex mcp remove ${SERVER_NAME}`,
    grok: `grok mcp remove --scope user ${SERVER_NAME}`,
    gemini: `gemini mcp remove -s user ${SERVER_NAME}`,
    qwen: `qwen mcp remove ${SERVER_NAME}`,
    copilot: `copilot mcp remove ${SERVER_NAME}`,
    droid: `droid mcp remove ${SERVER_NAME}`,
    kimi: `kimi mcp remove ${SERVER_NAME}`
  }
  return { agent, command: enabled ? add[agent] : remove[agent] }
}

export const addSteps = (mcpPath: string): Step[] => AUTO_AGENTS.map((a) => stepFor(a, true, mcpPath))
export const removeSteps = (): Step[] => AUTO_AGENTS.map((a) => stepFor(a, false, ''))

export function runSteps(steps: Step[]): Promise<StepResult[]> {
  return Promise.all(
    steps.map(
      (step) =>
        new Promise<StepResult>((resolve) => {
          if (step.run) {
            Promise.resolve()
              .then(() => step.run!())
              .then(resolve, (error) => resolve({ agent: step.agent, ok: false, detail: (error instanceof Error ? error.message : String(error)).slice(0, 200) }))
            return
          }
          execFile(
            process.env.SHELL || '/bin/zsh',
            ['-lc', `export PATH="$HOME/.local/bin:$PATH"; ${step.command}`],
            { timeout: 30_000 },
            (error, stdout, stderr) =>
              resolve({
                agent: step.agent,
                ok: !error,
                detail: (error ? stderr || error.message : stdout).trim().slice(0, 200)
              })
          )
        })
    )
  )
}

/** Whether Claude Code has the vault among its user-scope servers, read from its own config. Undefined when that cannot be read. */
export function claudeRegistered(home = homedir()): boolean | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as { mcpServers?: Record<string, unknown> }
    return Boolean(parsed.mcpServers && Object.hasOwn(parsed.mcpServers, SERVER_NAME))
  } catch {
    return undefined
  }
}

const LOGIN = 'export PATH="$HOME/.local/bin:$PATH"; '

function shell(command: string, timeout = 30_000): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(process.env.SHELL || '/bin/zsh', ['-lc', `${LOGIN}${command}`], { timeout }, (error, stdout) => resolve({ ok: !error, stdout: stdout.trim() }))
  })
}

export function statusSteps(): Step[] {
  return AGENTS.map((agent) => {
    const { bin } = AGENT_INFO[agent]
    if (agent === 'cursor') {
      return {
        agent,
        command: `check cursor`,
        run: () => ({ agent, ok: true, detail: cursorRegistered() ? 'registered' : existsSync(join(homedir(), '.cursor')) ? 'missing' : 'notinstalled' })
      }
    }
    if (agent === 'claude') {
      // `claude mcp list` health-checks every server the person has and takes about nine seconds, so Claude Code's own config is read instead.
      return {
        agent,
        command: 'check claude',
        run: async () => {
          if (!(await shell('command -v claude')).ok) return { agent, ok: true, detail: 'notinstalled' }
          const registered = claudeRegistered()
          if (registered !== undefined) return { agent, ok: true, detail: registered ? 'registered' : 'missing' }
          const slow = await shell(`if claude mcp list 2>/dev/null | grep -q ${SERVER_NAME}; then echo registered; else echo missing; fi`)
          return { agent, ok: true, detail: slow.stdout || 'unknown' }
        }
      }
    }
    return { agent, command: `command -v ${bin} >/dev/null || { echo notinstalled; exit 0; }; if ${bin} mcp list 2>/dev/null | grep -q ${SERVER_NAME}; then echo registered; else echo missing; fi` }
  })
}
