import { strict as assert } from 'node:assert'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { agentStates, apply, firstRun, heal, readDesired, setDesired, setUpEverything, type SetupDeps } from './autosetup'
import { guardEnabled, setGuard } from './prompt-guard'
import type { Step, StepResult } from './register'

type States = Record<'claude' | 'codex' | 'grok', 'registered' | 'missing' | 'notinstalled'>

function fixture(states: States, answers: (string | null)[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'sv-auto-'))
  const store = new Map<string, unknown>()
  const calls: string[] = []
  const notices: string[] = []
  const logs: string[] = []
  const trustCalls: number[] = []
  const trust = { result: { ok: true, trusted: 1, already: 0 } as import('./codex-trust').TrustResult }
  const asked: { choices: string[]; rich?: { items: { name: string; note?: string }[] }; promptedWhenAsked: boolean }[] = []
  const deps: SetupDeps = {
    home,
    binDir: '/bin/secret',
    mcpPath: '/bin/secret/orca-secret-mcp',
    run: async (steps: Step[]): Promise<StepResult[]> =>
      steps.map((s) => {
        if (s.command.includes('notinstalled') || s.command.startsWith('check')) return { agent: s.agent, ok: true, detail: states[s.agent as keyof States] ?? 'notinstalled' }
        calls.push(`${s.agent}: ${s.command.includes('mcp add') ? 'add' : 'remove'}`)
        if (s.command.includes('mcp add')) states[s.agent as keyof States] = 'registered'
        return { agent: s.agent, ok: true, detail: '' }
      }),
    storage: { get: async (k) => store.get(k) ?? null, set: async (k, v) => void store.set(k, structuredClone(v)) },
    choose: async (p) => (asked.push({ choices: p.choices, rich: p.rich as never, promptedWhenAsked: store.get('setup:prompted') === true }), answers.shift() ?? null),
    notify: async (b) => void notices.push(b),
    log: (m) => void logs.push(m),
    trustCodex: async () => (trustCalls.push(1), trust.result)
  }
  return { deps, home, store, calls, notices, logs, asked, states, trustCalls, trust }
}

const ALL: States = { claude: 'missing', codex: 'missing', grok: 'missing' }

test('one click sets up every installed agent: the tool and the key check, and leaves uninstalled agents alone', async () => {
  const f = fixture({ claude: 'registered', codex: 'missing', grok: 'notinstalled' })
  const r = await setUpEverything(f.deps)
  assert.deepEqual(r, { agents: ['claude', 'codex'], problems: [] })
  assert.deepEqual(f.calls, ['codex: add'], 'only what was missing is added')
  assert.equal(guardEnabled(f.home, 'claude'), true)
  assert.equal(guardEnabled(f.home, 'codex'), true)
  assert.equal(existsSync(join(f.home, '.grok')), false, 'an agent that is not installed is not touched')
  assert.deepEqual(await readDesired(f.deps), { claude: { tool: true, guard: true }, codex: { tool: true, guard: true } })
  assert.match(readFileSync(join(f.home, '.codex', 'hooks.json'), 'utf8'), /orca-secret-guard/)
  assert.equal(f.trustCalls.length, 1, 'Codex is asked to trust the key check, once')
})

test('healing puts back what an update or a rewrite removed, and does nothing when nothing was ever set up', async () => {
  const f = fixture({ ...ALL, claude: 'registered', codex: 'registered', grok: 'notinstalled' })
  await heal(f.deps)
  assert.deepEqual(f.calls, [], 'with nothing wanted, nothing is done')
  await setUpEverything(f.deps)
  assert.equal(guardEnabled(f.home, 'codex'), true)
  setGuard(f.home, 'codex', false, '/bin/secret') // an agent rewrote its hooks file
  f.states.claude = 'missing' // and Claude lost its tool
  await heal(f.deps)
  assert.equal(guardEnabled(f.home, 'codex'), true, 'the key check is back')
  assert.deepEqual(f.calls, ['claude: add'], 'the tool is registered again')
  f.calls.length = 0
  await heal(f.deps)
  assert.deepEqual(f.calls, [], 'a second pass finds nothing to fix')
})

test('a choice to turn something off is remembered and not undone by healing', async () => {
  const f = fixture({ claude: 'registered', codex: 'registered', grok: 'registered' })
  await setUpEverything(f.deps)
  setGuard(f.home, 'grok', false, '/bin/secret')
  await setDesired(f.deps, 'grok', { guard: false })
  await heal(f.deps)
  assert.equal(guardEnabled(f.home, 'grok'), false, 'the person turned it off, so it stays off')
  assert.equal(guardEnabled(f.home, 'claude'), true)
})

test('the first run asks once, before showing anything, and "Set up everything" does it all', async () => {
  const f = fixture({ claude: 'registered', codex: 'missing', grok: 'notinstalled' }, ['Set up everything'])
  assert.equal(await firstRun(f.deps), 'done')
  assert.equal(f.asked.length, 1)
  assert.equal(f.asked[0].promptedWhenAsked, true, 'marked as asked before the dialog shows, so a reload cannot ask twice')
  assert.deepEqual(f.asked[0].choices, ['Set up everything', 'Not now'])
  assert.deepEqual(f.asked[0].rich?.items.map((i) => i.name), ['Claude Code', 'Codex'])
  assert.match(f.asked[0].rich?.items[1].note ?? '', /Marks only its own key check as trusted/, 'Codex says what will happen')
  assert.equal(guardEnabled(f.home, 'codex'), true)
  assert.match(f.notices[0], /set up for Claude Code, Codex/)
  assert.equal(await firstRun(f.deps), 'skipped', 'never asks again')
  assert.equal(f.asked.length, 1)
})

test('"Not now" changes nothing and is not asked again; no installed agent means no dialog', async () => {
  const f = fixture({ claude: 'missing', codex: 'missing', grok: 'missing' }, ['Not now'])
  assert.equal(await firstRun(f.deps), 'declined')
  assert.deepEqual(f.calls, [])
  assert.equal(guardEnabled(f.home, 'claude'), false)
  assert.equal(await firstRun(f.deps), 'skipped')

  const none = fixture({ claude: 'notinstalled', codex: 'notinstalled', grok: 'notinstalled' })
  assert.equal(await firstRun(none.deps), 'skipped')
  assert.equal(none.asked.length, 0)

  const closed = fixture({ claude: 'missing', codex: 'notinstalled', grok: 'notinstalled' }, [null])
  assert.equal(await firstRun(closed.deps), 'declined', 'a closed dialog counts as not now')
})

test('someone who already configured things is not asked', async () => {
  const f = fixture({ claude: 'registered', codex: 'registered', grok: 'registered' })
  await setDesired(f.deps, 'claude', { tool: true })
  assert.equal(await firstRun(f.deps), 'skipped')
  assert.equal(f.asked.length, 0)
})

test('states are read from each agent, and an unreadable answer is "unknown", never a guess', async () => {
  const f = fixture({ claude: 'registered', codex: 'missing', grok: 'notinstalled' })
  const extra = { gemini: 'notinstalled', qwen: 'notinstalled', cursor: 'notinstalled', droid: 'notinstalled', copilot: 'notinstalled', kimi: 'notinstalled' }
  assert.deepEqual(await agentStates(f.deps), { claude: 'registered', codex: 'missing', grok: 'notinstalled', ...extra })
  const odd = { ...f.deps, run: async () => [{ agent: 'claude', ok: true, detail: '???' }] as StepResult[] }
  const allUnknown = Object.fromEntries(Object.keys(await agentStates(f.deps)).map((a) => [a, 'unknown']))
  assert.deepEqual(await agentStates(odd), allUnknown)
  assert.deepEqual(await apply(odd, { claude: { tool: true, guard: false } }), [], 'an unknown state is left alone')
})

test('Codex is asked to trust only when its key check is wanted and in place, and a refusal is reported with what to do', async () => {
  const f = fixture({ claude: 'registered', codex: 'registered', grok: 'notinstalled' })
  await setDesired(f.deps, 'claude', { tool: true, guard: true })
  assert.deepEqual(await apply(f.deps, await readDesired(f.deps)), [])
  assert.equal(f.trustCalls.length, 0, 'not asked when Codex is not set up')

  await setDesired(f.deps, 'codex', { tool: true, guard: false })
  await apply(f.deps, await readDesired(f.deps))
  assert.equal(f.trustCalls.length, 0, 'not asked when the key check is not wanted')

  await setDesired(f.deps, 'codex', { guard: true })
  f.trust.result = { ok: false, error: 'Codex did not answer in time' }
  const problems = await apply(f.deps, await readDesired(f.deps))
  assert.equal(f.trustCalls.length, 1)
  assert.match(problems[0], /Codex: the key check was added but Codex has not trusted it yet \(Codex did not answer in time\)\. Open Codex and approve it there\./)
  assert.match(f.logs.join('\n'), /Codex trust failed/)
  f.trust.result = { ok: true, trusted: 0, already: 1 }
  assert.deepEqual(await apply(f.deps, await readDesired(f.deps)), [], 'once it is trusted, healing is quiet')
})
