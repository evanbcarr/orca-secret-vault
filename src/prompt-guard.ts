import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** What marks an entry as ours, so install is idempotent and removal never touches anyone else's hook. */
export const GUARD_MARK = 'orca-secret-guard'

export type GuardAgent = 'claude' | 'codex' | 'grok' | 'gemini' | 'qwen' | 'cursor' | 'droid'
export const GUARD_AGENTS: GuardAgent[] = ['claude', 'codex', 'grok', 'gemini', 'qwen', 'cursor', 'droid']
export const isGuardAgent = (value: unknown): value is GuardAgent => GUARD_AGENTS.includes(value as GuardAgent)

export const guardCommand = (binDir: string) => `node "${join(binDir, GUARD_MARK)}"`

type Entry = { matcher?: string; command?: string; hooks?: { type?: string; command?: string; timeout?: number }[] }
type HookFile = { hooks?: Record<string, Entry[]> } & Record<string, unknown>

/**
 * Where each agent keeps its before-prompt hook. `grouped` entries are `{ hooks: [{ command }] }`, `flat` ones are `{ command }`,
 * and `own` agents get a file of their own that is simply removed. Timeouts are in the unit the agent documents.
 */
const SPEC: Record<GuardAgent, { file: string[]; event: string; layout: 'grouped' | 'flat' | 'own'; timeout?: number; version?: number; status?: string }> = {
  claude: { file: ['.claude', 'settings.json'], event: 'UserPromptSubmit', layout: 'grouped', timeout: 10 },
  codex: { file: ['.codex', 'hooks.json'], event: 'UserPromptSubmit', layout: 'grouped', timeout: 10, status: 'Checking for keys' },
  grok: { file: ['.grok', 'hooks', 'secret-vault.json'], event: 'UserPromptSubmit', layout: 'own', timeout: 10 },
  gemini: { file: ['.gemini', 'settings.json'], event: 'BeforeAgent', layout: 'grouped', timeout: 10_000 },
  qwen: { file: ['.qwen', 'settings.json'], event: 'UserPromptSubmit', layout: 'grouped', timeout: 10 },
  droid: { file: ['.factory', 'settings.json'], event: 'UserPromptSubmit', layout: 'grouped' },
  cursor: { file: ['.cursor', 'hooks.json'], event: 'beforeSubmitPrompt', layout: 'flat', timeout: 10, version: 1 }
}

const ours = (e: Entry) => (typeof e.command === 'string' && e.command.includes(GUARD_MARK)) || (e.hooks ?? []).some((h) => typeof h.command === 'string' && h.command.includes(GUARD_MARK))

const pathOf = (home: string, agent: GuardAgent) => join(home, ...SPEC[agent].file)

function entryFor(agent: GuardAgent, binDir: string): Entry {
  const spec = SPEC[agent]
  const command = guardCommand(binDir)
  if (spec.layout === 'flat') return { command, ...(spec.timeout ? { timeout: spec.timeout } : {}) } as Entry
  return { hooks: [{ type: 'command', command, ...(spec.timeout ? { timeout: spec.timeout } : {}), ...(spec.status ? { statusMessage: spec.status } : {}) }] }
}

type Read = { kind: 'missing' } | { kind: 'ok'; value: HookFile } | { kind: 'bad' }

function readJson(path: string): Read {
  if (!existsSync(path)) return { kind: 'missing' }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { kind: 'ok', value: parsed as HookFile } : { kind: 'bad' }
  } catch {
    return { kind: 'bad' }
  }
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.secret-vault.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temp, path)
}

export function guardEnabled(home: string, agent: GuardAgent): boolean {
  const file = readJson(pathOf(home, agent))
  return file.kind === 'ok' && !!file.value.hooks?.[SPEC[agent].event]?.some(ours)
}

/** Adds the hook. Refuses, without writing, when an existing file is not readable JSON. */
export function setGuard(home: string, agent: GuardAgent, enabled: boolean, binDir: string): { ok: true } | { ok: false; error: string } {
  try {
    return writeGuard(home, agent, enabled, binDir)
  } catch (error) {
    return { ok: false, error: `${pathOf(home, agent)} could not be changed (${error instanceof Error ? error.message.slice(0, 120) : 'unknown error'}), so it was left alone.` }
  }
}

function writeGuard(home: string, agent: GuardAgent, enabled: boolean, binDir: string): { ok: true } | { ok: false; error: string } {
  const spec = SPEC[agent]
  const path = pathOf(home, agent)
  const existing = readJson(path)
  if (existing.kind === 'bad') return { ok: false, error: `${path} is not valid JSON, so it was left alone.` }

  if (spec.layout === 'own') {
    if (!enabled) {
      rmSync(path, { force: true })
      return { ok: true }
    }
    writeJson(path, { hooks: { [spec.event]: [entryFor(agent, binDir)] } })
    return { ok: true }
  }

  // A marked entry inside a shared file, next to whatever the agent and the person already have there.
  const file: HookFile = existing.kind === 'ok' ? existing.value : {}
  if (spec.version !== undefined && file.version === undefined) file.version = spec.version
  const hooks = (file.hooks ??= {})
  const groups = (hooks[spec.event] ??= [])
  const without = groups.filter((g) => !ours(g))
  if (enabled) without.push(entryFor(agent, binDir))
  if (without.length > 0) hooks[spec.event] = without
  else delete hooks[spec.event]
  if (existing.kind === 'ok' && !existsSync(`${path}.secret-vault.bak`)) copyFileSync(path, `${path}.secret-vault.bak`)
  writeJson(path, file)
  return { ok: true }
}

/**
 * Grok also reads Claude Code's hooks, so while Claude Code's key check is on, Grok already has it. A second copy in Grok's own folder
 * would run the check twice, and Grok's own switch could not turn the check off. So Grok's own file exists only when Grok wants the check
 * and Claude Code's is not already providing it.
 */
export function effectiveGuard(home: string, agent: GuardAgent): boolean {
  return agent === 'grok' ? guardEnabled(home, 'claude') || guardEnabled(home, 'grok') : guardEnabled(home, agent)
}

export function reconcileGrok(home: string, binDir: string, wantGrok: boolean): { ok: true } | { ok: false; error: string } {
  const claudeOn = guardEnabled(home, 'claude')
  const own = guardEnabled(home, 'grok')
  let result: { ok: true } | { ok: false; error: string } = { ok: true }
  if (claudeOn && own) result = setGuard(home, 'grok', false, binDir)
  else if (!claudeOn && wantGrok && !own) result = setGuard(home, 'grok', true, binDir)
  else if (!claudeOn && !wantGrok && own) result = setGuard(home, 'grok', false, binDir)
  return result
}

/**
 * Turns Claude Code's key check off without leaving Grok bare. If Grok wants the check and has been relying on Claude Code's, Grok's own hook
 * goes in first, and if that cannot be done nothing is turned off. If Claude Code's cannot then be removed, Grok's new copy is taken back out
 * so the check never runs twice.
 */
export function disableClaudeGuard(home: string, binDir: string, grokWantsIt: boolean): { ok: true } | { ok: false; error: string } {
  if (grokWantsIt && guardEnabled(home, 'claude')) {
    const own = setGuard(home, 'grok', true, binDir)
    if (!own.ok) return { ok: false, error: `Claude Code's key check was left on, because Grok relies on it and its own could not be set up: ${own.error}` }
  }
  const done = setGuard(home, 'claude', false, binDir)
  if (!done.ok) reconcileGrok(home, binDir, grokWantsIt)
  return done
}
