import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { AGENT_INFO, AGENTS, AUTO_AGENTS } from './agents'
import { guardEnabled, GUARD_AGENTS, GUARD_MARK, setGuard } from './prompt-guard'
import { runSteps, statusSteps, stepFor } from './register'

const MCP = "/Users/x/Library/Application Support/orca/it's/orca-secret-mcp"

test('every agent is covered by one-click setup, and the untested ones are marked', () => {
  assert.deepEqual(AUTO_AGENTS, AGENTS)
  assert.deepEqual(AGENTS.filter((a) => AGENT_INFO[a].tested), ['claude', 'codex', 'grok'])
  assert.deepEqual(GUARD_AGENTS.slice().sort(), AGENTS.filter((a) => AGENT_INFO[a].guard).sort(), 'the guard list and the agent table agree')
  assert.equal(AGENT_INFO.copilot.guard, false)
  assert.equal(AGENT_INFO.kimi.guard, false)
})

test('each agent registers the tool with its own documented command, with the path quoted', () => {
  const add = (a: Parameters<typeof stepFor>[0]) => stepFor(a, true, MCP).command
  assert.match(add('gemini'), /^gemini mcp add -s user secret-vault node '.*it'\\''s\/orca-secret-mcp'$/)
  assert.match(add('qwen'), /^qwen mcp add secret-vault node '/)
  assert.match(add('copilot'), /^copilot mcp add secret-vault -- node '/)
  assert.match(add('kimi'), /^kimi mcp add --transport stdio secret-vault -- node '/)
  assert.match(add('droid'), /^droid mcp add secret-vault 'node /)
  assert.equal(stepFor('gemini', false, '').command, 'gemini mcp remove -s user secret-vault')
  for (const a of AGENTS) if (a !== 'cursor' && a !== 'claude') assert.match(statusSteps().find((s) => s.agent === a)!.command, new RegExp(`command -v ${AGENT_INFO[a].bin} `))
})

test('Cursor is registered by editing its own mcp.json, keeping everything else, and left alone when the file is unreadable', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-cursor-'))
  const saved = process.env.HOME
  process.env.HOME = home
  try {
    assert.equal((await runSteps(statusSteps().filter((s) => s.agent === 'cursor')))[0].detail, 'notinstalled')
    mkdirSync(join(home, '.cursor'))
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } }, keep: 1 }))
    assert.equal((await runSteps(statusSteps().filter((s) => s.agent === 'cursor')))[0].detail, 'missing')
    assert.equal((await runSteps([stepFor('cursor', true, MCP)]))[0].ok, true)
    const file = JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'))
    assert.deepEqual(file.mcpServers['secret-vault'], { command: 'node', args: [MCP] })
    assert.deepEqual(file.mcpServers.other, { command: 'x' })
    assert.equal(file.keep, 1)
    assert.equal(existsSync(join(home, '.cursor', 'mcp.json.secret-vault.bak')), true)
    assert.equal((await runSteps(statusSteps().filter((s) => s.agent === 'cursor')))[0].detail, 'registered')
    await runSteps([stepFor('cursor', false, '')])
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers), ['other'])
    writeFileSync(join(home, '.cursor', 'mcp.json'), '{ nope')
    const bad = (await runSteps([stepFor('cursor', true, MCP)]))[0]
    assert.equal(bad.ok, false)
    assert.equal(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8'), '{ nope')
  } finally {
    process.env.HOME = saved
  }
})

test('the key check goes into each agent’s own hook file, under its own event name, and leaves the rest of the file alone', () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-hooks-'))
  const bin = '/bin/secret'
  const read = (...p: string[]) => JSON.parse(readFileSync(join(home, ...p), 'utf8'))
  for (const dir of ['.gemini', '.qwen', '.factory', '.cursor']) mkdirSync(join(home, dir))
  writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ theme: 'dark', hooks: { BeforeAgent: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }))
  writeFileSync(join(home, '.factory', 'settings.json'), JSON.stringify({ model: 'x' }))

  for (const a of ['gemini', 'qwen', 'droid', 'cursor'] as const) {
    assert.equal(guardEnabled(home, a), false)
    assert.deepEqual(setGuard(home, a, true, bin), { ok: true })
    assert.equal(guardEnabled(home, a), true, a)
    assert.deepEqual(setGuard(home, a, true, bin), { ok: true })
  }
  const gemini = read('.gemini', 'settings.json')
  assert.equal(gemini.theme, 'dark')
  assert.equal(gemini.hooks.BeforeAgent.length, 2, 'ours is added next to the existing hook, once')
  assert.equal(gemini.hooks.BeforeAgent[1].hooks[0].timeout, 10_000, 'Gemini counts milliseconds')
  assert.equal(read('.qwen', 'settings.json').hooks.UserPromptSubmit[0].hooks[0].timeout, 10)
  assert.equal(read('.factory', 'settings.json').model, 'x')
  assert.ok(read('.factory', 'settings.json').hooks.UserPromptSubmit[0].hooks[0].command.includes(GUARD_MARK))
  const cursor = read('.cursor', 'hooks.json')
  assert.equal(cursor.version, 1)
  assert.match(cursor.hooks.beforeSubmitPrompt[0].command, new RegExp(GUARD_MARK))

  for (const a of ['gemini', 'qwen', 'droid', 'cursor'] as const) {
    assert.deepEqual(setGuard(home, a, false, bin), { ok: true })
    assert.equal(guardEnabled(home, a), false, a)
  }
  assert.deepEqual(read('.gemini', 'settings.json').hooks.BeforeAgent, [{ hooks: [{ type: 'command', command: 'mine' }] }], 'only our entry is removed')
  assert.equal(read('.cursor', 'hooks.json').hooks.beforeSubmitPrompt, undefined)
})

test('the guard script reads Cursor’s workspace folder and Qwen’s submitted prompt', () => {
  const text = readFileSync(new URL('../bin/orca-secret-guard', import.meta.url), 'utf8')
  assert.match(text, /workspace_roots/)
  assert.match(text, /submitted_prompt/)
})

test('Grok has the key check through Claude Code while that is on, and gets a copy of its own only when it is not', async () => {
  const { effectiveGuard, reconcileGrok } = await import('./prompt-guard')
  const home = mkdtempSync(join(tmpdir(), 'sv-grok-'))
  const own = () => guardEnabled(home, 'grok')
  const bin = '/bin/secret'

  assert.equal(effectiveGuard(home, 'grok'), false)
  setGuard(home, 'claude', true, bin)
  reconcileGrok(home, bin, true)
  assert.equal(own(), false, 'no second copy while Claude Code provides it')
  assert.equal(effectiveGuard(home, 'grok'), true, 'Grok is covered through Claude Code')
  reconcileGrok(home, bin, false)
  assert.equal(effectiveGuard(home, 'grok'), true, 'turning Grok off cannot remove what Claude Code provides')

  setGuard(home, 'claude', false, bin)
  reconcileGrok(home, bin, true)
  assert.equal(own(), true, 'with Claude Code off, Grok gets its own copy')
  assert.equal(effectiveGuard(home, 'grok'), true)

  setGuard(home, 'claude', true, bin)
  reconcileGrok(home, bin, true)
  assert.equal(own(), false, 'when Claude Code turns it on, Grok’s own copy goes, so the check never runs twice')
  assert.equal(effectiveGuard(home, 'grok'), true)

  setGuard(home, 'claude', false, bin)
  reconcileGrok(home, bin, false)
  assert.equal(own(), false)
  assert.equal(effectiveGuard(home, 'grok'), false, 'both off: nothing holds the message')
})

test('turning Claude Code’s check off hands Grok its own copy first, refuses if that cannot be done, and takes the copy back if Claude’s cannot be removed', async () => {
  const { disableClaudeGuard } = await import('./prompt-guard')
  const bin = '/bin/secret'
  const fresh = () => { const h = mkdtempSync(join(tmpdir(), 'sv-handoff-')); mkdirSync(join(h, '.claude')); mkdirSync(join(h, '.grok', 'hooks'), { recursive: true }); return h }

  const home = fresh()
  setGuard(home, 'claude', true, bin)
  assert.deepEqual(disableClaudeGuard(home, bin, true), { ok: true })
  assert.equal(guardEnabled(home, 'claude'), false)
  assert.equal(guardEnabled(home, 'grok'), true, 'Grok kept the check through its own copy')

  const blocked = fresh()
  setGuard(blocked, 'claude', true, bin)
  writeFileSync(join(blocked, '.grok', 'hooks', 'secret-vault.json'), '{ not json')
  const refused = disableClaudeGuard(blocked, bin, true)
  assert.equal(refused.ok, false)
  assert.equal(guardEnabled(blocked, 'claude'), true, 'nothing was turned off')

  const claudeBroken = fresh()
  setGuard(claudeBroken, 'claude', true, bin)
  const settings = join(claudeBroken, '.claude', 'settings.json')
  const original = readFileSync(settings, 'utf8')
  // Claude's settings become unreadable between the first step and the second: removing its hook fails.
  const { chmodSync } = await import('node:fs')
  chmodSync(join(claudeBroken, '.claude'), 0o500)
  try {
    const failed = disableClaudeGuard(claudeBroken, bin, true)
    assert.equal(failed.ok, false)
    assert.equal(readFileSync(settings, 'utf8'), original, 'Claude’s settings were left as they were')
    assert.equal(guardEnabled(claudeBroken, 'grok'), false, 'the extra Grok copy was taken back out, so the check does not run twice')
  } finally {
    chmodSync(join(claudeBroken, '.claude'), 0o700)
  }

  const noGrok = fresh()
  setGuard(noGrok, 'claude', true, bin)
  assert.deepEqual(disableClaudeGuard(noGrok, bin, false), { ok: true })
  assert.equal(guardEnabled(noGrok, 'grok'), false, 'no Grok copy when Grok did not want one')
})
