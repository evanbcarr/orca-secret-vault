import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'orca/testing'
import { runCommand } from './exec'
import { DAY, DEFAULT_POLICY, type AuditEvent, type Policy } from './model'
import { findKeys } from './formats'
import { createVault, listen, projectFor, type VaultDeps, type Request, type RunOptions, type Workspace } from './vault'

/** Orca rejects values that are not plain JSON (an `undefined` field is one). */
function assertJson(value: unknown, what: string) {
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${what} is not plain JSON`)
}

const SECRET = 'sk-test-VALUE-1234567890abcdef'

function fixture(opts: { answer?: string | null; choices?: (string | null)[]; name?: string | null; clip?: string | Error; saveCaught?: boolean; fetch?: VaultDeps['fetch']; realRun?: boolean; onChoose?: () => Promise<void>; agentSave?: boolean; agentDelete?: boolean; keyFiles?: VaultDeps['keyFiles'] } = {}) {
  const secrets = new Map<string, string>()
  const store = new Map<string, unknown>()
  const asked: string[] = []
  const chosen: { message: string; choices: string[] }[] = []
  const runs: RunOptions[] = []
  const answers = [...(opts.choices ?? [])]
  const globals: Policy = { ...DEFAULT_POLICY }
  const clip = { text: opts.clip ?? '', cleared: 0 }
  const notices: string[] = []
  const logs: string[] = []
  const savedEvents: string[] = []
  const flags: { saveCaught: boolean; failSecretSet: boolean; onSecretSet?: () => void } = { saveCaught: opts.saveCaught ?? true, failSecretSet: false }
  let now = 1_000 * DAY
  const workspaces: Workspace[] = [
    { projectId: 'A', project: 'alpha', path: '/work/alpha' },
    { projectId: 'A', project: 'alpha', path: '/work/alpha-wt/feature' },
    { projectId: 'B', project: 'beta', path: '/work/beta' },
    { projectId: null, path: '/work/loose' }
  ]
  const vault = createVault({
    secrets: { get: async (k) => secrets.get(k) ?? null, set: async (k, v) => { flags.onSecretSet?.(); if (flags.failSecretSet) throw new Error('key store refused'); secrets.set(k, v) }, delete: async (k) => void secrets.delete(k) },
    store: {
      get: async (k) => structuredClone(store.get(k) ?? null),
      set: async (k, v) => (assertJson(v, `storage ${k}`), void store.set(k, structuredClone(v))),
      delete: async (k) => void store.delete(k),
      keys: async () => [...store.keys()]
    },
    workspaces: async () => workspaces,
    hardenedMasking: async () => true,
    defaults: async () => ({ ...globals }),
    ask: async (p) => (asked.push(p.message), opts.answer === undefined ? SECRET : opts.answer),
    askName: async () => (opts.name === undefined ? 'new key' : opts.name),
    choose: async (p) => (await opts.onChoose?.(), chosen.push({ message: p.message, choices: p.choices, timeoutMs: p.timeoutMs, rich: p.rich, declineIndex: p.declineIndex } as { message: string; choices: string[] }), answers.shift() ?? null),
    run: async (o) => (runs.push(o), opts.realRun ? runCommand(o) : { code: 0, output: 'ran\n' }),
    fetch: opts.fetch,
    agentSave: async () => opts.agentSave ?? true,
    agentDelete: async () => opts.agentDelete ?? true,
    keyFiles: opts.keyFiles,
    agentSetup: async () => [{ agent: 'claude', tool: 'registered', guard: true }, { agent: 'codex', tool: 'missing', guard: false }],
    saveCaught: async () => flags.saveCaught,
    log: (m) => void logs.push(m),
    saved: (pid, name) => void savedEvents.push(`${pid}/${name}`),
    notify: async (b) => void notices.push(b),
    clipboard: {
      read: async () => { if (clip.text instanceof Error) throw clip.text; return clip.text },
      write: async (text) => { clip.text = text },
      clear: async () => { clip.cleared++; clip.text = '' }
    },
    now: () => now
  })
  return { vault, secrets, store, asked, chosen, runs, globals, clip, notices, logs, savedEvents, flags, advance: (ms: number) => (now += ms), workspaces, now: () => now }
}

const A = '/work/alpha'
const req = (r: Request) => r

test('worktrees of one repo share a project; the longest path wins', () => {
  const { workspaces } = fixture()
  assert.equal(projectFor(workspaces, '/work/alpha-wt/feature/src')?.id, 'A')
  assert.equal(projectFor(workspaces, '/work/alpha/sub/dir')?.id, 'A')
  assert.equal(projectFor(workspaces, '/work/alphabet'), undefined)
  assert.equal(projectFor(workspaces, '/work/loose'), undefined)
})

test('request stores the value, never returns it, and does not ask twice', async () => {
  const f = fixture()
  const first = await f.vault.handle(req({ op: 'request', cwd: A, name: 'OPENAI_API_KEY', why: 'tests' }))
  assert.deepEqual(first, { ok: true, name: 'OPENAI_API_KEY', existed: false })
  assert.ok(!JSON.stringify(first).includes('VALUE'))
  assert.deepEqual(await f.vault.handle(req({ op: 'request', cwd: '/work/alpha-wt/feature', name: 'OPENAI_API_KEY' })), { ok: true, name: 'OPENAI_API_KEY', existed: true })
  assert.equal(f.asked.length, 1)
  assert.deepEqual(await f.vault.handle(req({ op: 'list', cwd: A })), { ok: true, project: 'alpha', names: ['OPENAI_API_KEY'] })
})

test('replace asks again, warns the old value is lost, and keeps history', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  f.advance(DAY)
  const again = await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN', replace: true }))
  assert.deepEqual(again, { ok: true, name: 'TOKEN', existed: false })
  assert.equal(f.asked.length, 2)
  assert.match(f.asked[1], /Replace TOKEN\? The current value is lost/)
  const [view] = await f.vault.admin.overview()
  assert.equal(view.keys[0].createdAt, 1_000 * DAY)
  assert.equal(view.keys[0].changedAt, 1_001 * DAY)
})

test('keys are isolated per project, and refusals are clear', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  assert.deepEqual(await f.vault.handle(req({ op: 'list', cwd: '/work/beta' })), { ok: true, project: 'beta', names: [] })
  const other = await f.vault.handle(req({ op: 'execute', cwd: '/work/beta', names: ['TOKEN'], argv: ['true'] }))
  assert.equal(other.ok, false)
  const declined = fixture({ answer: null })
  assert.equal((await declined.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))).ok, false)
  assert.equal(declined.secrets.size, 0)
  assert.equal((await declined.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))).ok === false && (await declined.vault.admin.save('A', 'alpha', 'TOKEN', false) as { declined?: boolean }).declined, true, 'a closed popup is marked declined')
  assert.equal((await f.vault.handle(req({ op: 'request', cwd: A, name: 'bad name' }))).ok, false)
  const outside = await f.vault.handle(req({ op: 'list', cwd: '/elsewhere' }))
  assert.match((outside as { error: string }).error, /not inside an Orca project/)
  assert.equal((await f.vault.handle({ op: 'list', cwd: 'relative' } as Request)).ok, false)
})

test('the socket has no read, delete or policy operation', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  for (const op of ['resolve', 'forget', 'setPolicy', 'audit']) {
    const r = await f.vault.handle({ op, cwd: A, name: 'TOKEN' } as unknown as Request)
    assert.equal(r.ok, false, op)
    assert.match((r as { error: string }).error, /out of date.*Restart this agent session/, 'a stale tool is told what to do')
  }
  assert.equal(f.secrets.size, 1)
})

test('inspect says what a key looks like, never what it is', async () => {
  const f = fixture({ answer: 'sk-ant-admin01-ZZSECRETPARTZZ' })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'ANTHROPIC_API_KEY' }))
  const r = (await f.vault.handle(req({ op: 'inspect', cwd: A, name: 'ANTHROPIC_API_KEY' }))) as Record<string, unknown>
  assert.match(String(r.format), /Admin key/)
  assert.equal(r.length, 'sk-ant-admin01-ZZSECRETPARTZZ'.length)
  assert.ok(!JSON.stringify(r).includes('SECRETPART'))
  assert.equal(((await f.vault.handle(req({ op: 'inspect', cwd: A, name: 'NOPE' }))) as Record<string, unknown>).exists, false)
})

test('execute runs in the worker with the values and records an audit event without the command text', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const r = await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['curl', '-s', 'https://x.test/?q=secret'], env: { PATH: '/bin' }, agent: 'claude-code' }))
  assert.deepEqual(r, { ok: true, output: 'ran\n', code: 0 })
  assert.deepEqual(f.runs[0].values, { TOKEN: SECRET })
  assert.equal(f.runs[0].cwd, A)
  const log = await f.vault.admin.audit('A')
  const run = log.find((e: AuditEvent) => e.action === 'run')!
  assert.equal(run.agent, 'claude-code')
  assert.equal(run.executable, 'curl')
  assert.match(run.hash ?? '', /^[0-9a-f]{16}$/)
  assert.ok(!JSON.stringify(log).includes('secret'))
  const [view] = await f.vault.admin.overview()
  assert.equal(view.keys[0].lastUsedAt, 1_000 * DAY)
})

test('an allowlisted key runs only as a matching direct command', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { allow: [{ executable: 'curl', args: ['-s', 'https://api.openai.com/*'] }] })
  const shell = await f.vault.handle(req({ op: 'execute', cwd: A, shell: 'curl -s https://api.openai.com/v1' }))
  assert.match((shell as { error: string }).error, /direct command/)
  const wrong = await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['curl', '-s', 'https://evil.test'] }))
  assert.match((wrong as { error: string }).error, /not allowed/)
  assert.equal(f.runs.length, 0)
  const ok = await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['curl', '-s', 'https://api.openai.com/v1/models'] }))
  assert.equal(ok.ok, true)
  assert.deepEqual((await f.vault.admin.audit('A')).filter((e) => e.action === 'denied').map((e) => e.outcome), ['not on allowlist', 'shell not allowed'])
})

test('approve on use: once, session, hour, always-exact, deny and silence', async () => {
  const f = fixture({ choices: ['Allow once', 'Deny', 'Allow for this session', 'Always allow these arguments', null] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'session' })
  const run = (argv: string[]) => f.vault.handle(req({ op: 'execute', cwd: A, argv, agent: 'codex' }))

  assert.equal((await run(['echo', '1'])).ok, true) // once
  assert.deepEqual(f.chosen[0].choices, ['Allow once', 'Allow for this session', 'Always allow these arguments', 'Deny'])
  assert.match(f.chosen[0].message, /Codex wants to use TOKEN/)
  assert.equal((await run(['echo', '2'])).ok, false) // asked again: Deny
  assert.equal((await run(['echo', '3'])).ok, true) // session granted
  assert.equal((await run(['echo', '4'])).ok, true) // no new prompt
  assert.equal(f.chosen.length, 3)
  const f2 = fixture({ choices: ['Always allow these arguments', null] })
  await f2.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f2.vault.admin.setProjectPolicy('A', { approval: 'every' })
  assert.equal((await f2.vault.handle(req({ op: 'execute', cwd: A, argv: ['make'] }))).ok, true)
  assert.equal((await f2.vault.handle(req({ op: 'execute', cwd: A, argv: ['make'] }))).ok, true) // remembered
  assert.equal(f2.chosen.length, 1)
  assert.equal((await f2.vault.handle(req({ op: 'execute', cwd: A, argv: ['make', 'other'] }))).ok, false) // silence denies
})

test('an hour grant expires, and a shell string cannot be remembered as always', async () => {
  const f = fixture({ choices: ['Allow for 1 hour', 'Allow once'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'hour' })
  await f.vault.handle(req({ op: 'execute', cwd: A, shell: 'make' }))
  assert.ok(!f.chosen[0].choices.includes('Always allow these arguments'))
  await f.vault.handle(req({ op: 'execute', cwd: A, shell: 'make' }))
  assert.equal(f.chosen.length, 1)
  f.advance(61 * 60 * 1000)
  await f.vault.handle(req({ op: 'execute', cwd: A, shell: 'make' }))
  assert.equal(f.chosen.length, 2)
})

test('project policy applies to new keys and a key override wins', async () => {
  const f = fixture({ choices: ['Deny'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'ONE' }))
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TWO' }))
  await f.vault.admin.setProjectPolicy('A', { approval: 'every' })
  await f.vault.admin.setKeyOverride('A', 'TWO', { approval: 'off' })
  assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TWO'], argv: ['true'] }))).ok, true)
  assert.equal(f.chosen.length, 0)
  assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, names: ['ONE'], argv: ['true'] }))).ok, false)
  assert.equal(f.chosen.length, 1)
})

test('an expired key is blocked, and replacing it clears the old expiry', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setExpiry('A', 'TOKEN', f.now() + DAY)
  assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['true'] }))).ok, true)
  f.advance(2 * DAY)
  const blocked = await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['true'] }))
  assert.equal((blocked as { error: string }).error, 'TOKEN is expired; ask the user to replace it.')
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN', replace: true }))
  assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['true'] }))).ok, true)
  assert.equal((await f.vault.admin.overview())[0].keys[0].expiresAt, undefined)
})

test('audit can be switched off per project, and delete removes value, grant and key', async () => {
  const f = fixture()
  await f.vault.admin.setProjectPolicy('A', { audit: false })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['true'] }))
  assert.deepEqual(await f.vault.admin.audit('A'), [])
  await f.vault.admin.setProjectPolicy('A', {})
  await f.vault.admin.remove('A', 'TOKEN')
  assert.equal(f.secrets.size, 0)
  assert.deepEqual(await f.vault.handle(req({ op: 'list', cwd: A })), { ok: true, project: 'alpha', names: [] })
  assert.equal((await f.vault.admin.audit('A'))[0].action, 'delete')
})

test('reminders fire once per stage; orphaned projects can be re-linked by choice', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setExpiry('A', 'TOKEN', f.now() + 6 * DAY)
  const first = await f.vault.admin.reminders()
  assert.equal(first.length, 1)
  assert.match(first[0].text, /under a week/)
  assert.deepEqual(await f.vault.admin.reminders(), [])
  f.workspaces.splice(0, 2) // project A disappears from Orca
  const orphan = (await f.vault.admin.overview()).find((v) => v.id === 'A')!
  assert.equal(orphan.known, false)
  assert.equal(orphan.name, 'alpha')
  assert.equal(await f.vault.admin.rebind('A', 'B'), 1)
  assert.deepEqual(await f.vault.handle(req({ op: 'list', cwd: '/work/beta' })), { ok: true, project: 'beta', names: ['TOKEN'] })
  assert.equal(f.secrets.get('p/B/TOKEN'), SECRET)
})

// End to end: a real socket, the real CLI and MCP processes, a real command run in the worker side.
const bin = (name: string) => fileURLToPath(new URL(`../bin/${name}`, import.meta.url))

function exec(file: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, input?: string) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn('node', [file, ...args], { env: { ...process.env, ...env }, cwd })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => resolve({ code, out, err }))
    child.stdin.end(input ?? '')
  })
}

test('end to end: CLI and MCP never print a value, evasion is masked, the agent is named in the audit log', async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'sv-proj-')))
  mkdirSync(join(project, 'src'))
  const secret = 'sk-test-ENDTOEND-987654321'
  const store = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  const vault = createVault({
    secrets: { get: async (k) => secrets.get(k) ?? null, set: async (k, v) => void secrets.set(k, v), delete: async (k) => void secrets.delete(k) },
    store: { get: async (k) => structuredClone(store.get(k) ?? null), set: async (k, v) => void store.set(k, structuredClone(v)), delete: async (k) => void store.delete(k), keys: async () => [...store.keys()] },
    workspaces: async () => [{ projectId: 'P', project: 'proj', path: project }],
    hardenedMasking: async () => true,
    defaults: async () => ({ ...DEFAULT_POLICY }),
    ask: async () => secret,
    askName: async () => 'MY_KEY',
    clipboard: { read: async () => '', write: async () => {}, clear: async () => {} },
    saveCaught: async () => true,
    notify: async () => {},
    choose: async () => 'Allow once',
    run: runCommand,
    now: () => Date.now()
  })
  const socket = join(mkdtempSync(join(tmpdir(), 'sv-sock-')), 'sock')
  const server = await listen(socket, (r) => vault.handle(r), () => {})
  try {
    const env = { ORCA_SECRET_SOCKET: socket }
    const cwd = join(project, 'src')
    const asked = await exec(bin('orca-secret'), ['request', 'MY_KEY', '--why', 'tests'], env, cwd)
    assert.equal(asked.out.trim(), 'saved MY_KEY', asked.err)

    const run = await exec(bin('orca-secret'), ['run', '--only', 'MY_KEY', '--', 'sh', '-c', 'echo "key=$MY_KEY"; echo "$MY_KEY" >&2; test -n "$MY_KEY"'], env, cwd)
    assert.equal(run.code, 0, run.err)
    assert.match(run.out, /key=\[hidden:MY_KEY\]/)
    assert.ok(!run.out.includes(secret) && !run.err.includes(secret))

    for (const transform of ['rev', 'base64', 'xxd -p | tr -d "\\n"', 'sed "s/./& /g"']) {
      const evaded = await exec(bin('orca-secret'), ['run', '--only', 'MY_KEY', '--', 'sh', '-c', `echo "$MY_KEY" | ${transform}`], env, cwd)
      assert.match(evaded.out, /\[hidden:MY_KEY\]/, `${transform} leaked: ${evaded.out}`)
    }

    const inspected = await exec(bin('orca-secret'), ['inspect', 'MY_KEY'], env, cwd)
    assert.match(inspected.out, /26 characters/)
    assert.ok(!inspected.out.includes(secret))

    const missing = await exec(bin('orca-secret'), ['run', '--only', 'NOPE', '--', 'true'], env, cwd)
    assert.notEqual(missing.code, 0)
    assert.match(missing.err, /not saved/)
    assert.match((await exec(bin('orca-secret'), ['list'], env, tmpdir())).err, /not inside an Orca project/)
    assert.match((await exec(bin('orca-secret'), ['list'], { ORCA_SECRET_SOCKET: join(tmpdir(), 'no-such-socket') }, cwd)).err, /not running/)

    const rpc = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test-agent' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_with_secrets', arguments: { command: 'echo $MY_KEY' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_secrets', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'inspect_secret', arguments: { name: 'MY_KEY' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'run_with_secrets', arguments: { argv: ['sh', '-c', 'echo $MY_KEY'] } } }
    ]
    const mcp = await exec(bin('orca-secret-mcp'), [], env, cwd, rpc.map((m) => JSON.stringify(m)).join('\n') + '\n')
    const replies = mcp.out.trim().split('\n').map((l) => JSON.parse(l)).sort((a, b) => a.id - b.id) // replies may arrive out of order
    assert.equal(replies.length, 6, mcp.err)
    assert.deepEqual(replies[1].result.tools.map((t: { name: string }) => t.name), ['request_secret', 'run_with_secrets', 'inspect_secret', 'save_secret_from_file', 'delete_secret', 'save_secret', 'authenticated_request', 'hook_status', 'test_redaction', 'list_secrets'])
    assert.match(replies[2].result.content[0].text, /\[hidden:MY_KEY\]\n\[exit 0\]/)
    assert.equal(replies[3].result.content[0].text, 'MY_KEY')
    assert.match(replies[4].result.content[0].text, /26 characters/)
    assert.match(replies[5].result.content[0].text, /\[hidden:MY_KEY\]/)
    assert.ok(!mcp.out.includes(secret))
    assert.ok((await vault.admin.audit('P')).some((e) => e.agent === 'test-agent' && e.action === 'run'))
  } finally {
    server.close()
  }
})

test('everything the panel receives and everything stored is plain JSON', async () => {
  const f = fixture({ choices: ['Allow once'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'NEVER_USED' }))
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'USED' }))
  await f.vault.admin.setKeyOverride('A', 'USED', { approval: 'every' })
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['USED'], argv: ['true'] }))
  await f.vault.admin.setExpiry('A', 'USED', f.now() + 6 * DAY)
  await f.vault.admin.reminders()
  assertJson(await f.vault.admin.overview(), 'overview')
  assertJson(await f.vault.admin.audit('A'), 'audit')
  const [view] = await f.vault.admin.overview()
  assert.ok(!('lastUsedAt' in view.keys.find((k) => k.name === 'NEVER_USED')!), 'an unused key has no lastUsedAt field')
})

test('the panel shows the last six characters only for long keys, and older records are filled in once', async () => {
  const long = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz-QRSTUV'
  const f = fixture({ answer: long })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'LONG_KEY' }))
  const short = fixture({ answer: 'tiny-secret' })
  await short.vault.handle(req({ op: 'request', cwd: A, name: 'SHORT_KEY' }))
  assert.equal((await f.vault.admin.overview())[0].keys[0].hint, 'QRSTUV')
  assert.equal((await short.vault.admin.overview())[0].keys[0].hint, undefined)
  assertJson(await short.vault.admin.overview(), 'overview')

  const old = fixture()
  old.store.set('meta:A', { LEGACY: { createdAt: 1, changedAt: 1, length: 0, override: {}, approvedCommands: [] } })
  old.secrets.set('p/A/LEGACY', long)
  const [view] = await old.vault.admin.overview()
  assert.equal(view.keys[0].length, long.length)
  assert.equal(view.keys[0].hint, 'QRSTUV')
  assert.ok(!JSON.stringify(await old.vault.handle(req({ op: 'inspect', cwd: A, name: 'LEGACY' }))).includes('QRSTUV'), 'agents never get the suffix')
  assert.ok(!JSON.stringify(await old.vault.handle(req({ op: 'list', cwd: A }))).includes('QRSTUV'))
})

test('the agent and its tab are recorded, trimmed, and never a secret', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN', agent: 'codex-mcp-client', terminal: 'term_abcdef' }))
  await f.vault.handle(req({ op: 'execute', cwd: A, argv: ['make'], agent: 'codex-mcp-client', terminal: 'x'.repeat(500) }))
  const log = await f.vault.admin.audit('A')
  assert.equal(log.find((e) => e.action === 'request')?.terminal, 'term_abcdef')
  assert.equal(log.find((e) => e.action === 'run')?.terminal?.length, 80)
  assertJson(log, 'audit')
})

test('global defaults from Settings sit under the project and the key', async () => {
  const f = fixture({ choices: ['Deny', 'Deny', 'Deny'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'ONE' }))
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TWO' }))
  f.globals.approval = 'every'
  const run = (names: string[]) => f.vault.handle(req({ op: 'execute', cwd: A, names, argv: ['true'] }))

  assert.equal((await run(['ONE'])).ok, false, 'the global default applies when nothing else says otherwise')
  assert.equal(f.chosen.length, 1)
  await f.vault.admin.setProjectPolicy('A', { approval: 'off' })
  assert.equal((await run(['ONE'])).ok, true, 'a project policy beats the global default')
  await f.vault.admin.setKeyOverride('A', 'TWO', { approval: 'every' })
  assert.equal((await run(['TWO'])).ok, false, 'a key override beats the project policy')
  const [view] = await f.vault.admin.overview()
  assert.equal(view.global.approval, 'every')
  assert.equal(view.keys.find((k) => k.name === 'ONE')?.policy.approval, 'off')
  assertJson(view, 'overview')

  const g = fixture()
  g.globals.audit = false
  await g.vault.handle(req({ op: 'request', cwd: A, name: 'QUIET' }))
  assert.deepEqual(await g.vault.admin.audit('A'), [], 'audit off globally records nothing')
  await g.vault.admin.setProjectPolicy('A', { audit: true })
  await g.vault.handle(req({ op: 'execute', cwd: A, argv: ['true'] }))
  assert.equal((await g.vault.admin.audit('A')).length, 1, 'a project can switch it back on')
})

test('the plus button asks for a name, then the private value, and tidies the name', async () => {
  const f = fixture({ name: ' stripe secret-key ' })
  const r = await f.vault.admin.create('A', 'alpha')
  assert.deepEqual(r, { ok: true, name: 'STRIPE_SECRET_KEY', existed: false })
  assert.match(f.asked[0], /^Enter STRIPE_SECRET_KEY/)
  assert.deepEqual((await f.vault.handle(req({ op: 'list', cwd: A }))), { ok: true, project: 'alpha', names: ['STRIPE_SECRET_KEY'] })

  const again = await f.vault.admin.create('A', 'alpha')
  assert.deepEqual(again, { ok: true, name: 'STRIPE_SECRET_KEY', existed: true })
  assert.equal(f.asked.length, 1, 'an existing key is not asked for again')

  const cancelled = fixture({ name: null })
  assert.deepEqual(await cancelled.vault.admin.create('A', 'alpha'), { ok: false, error: 'Cancelled.', declined: true })
  assert.equal(cancelled.asked.length, 0, 'no value popup after cancelling the name')
  const bad = await fixture({ name: '9 lives' }).vault.admin.create('A', 'alpha')
  assert.equal(bad.ok, false)
  assert.match((bad as { error: string }).error, /must look like/)
})

const OPENAI = `sk-proj-${'A'.repeat(70)}TAIL99`

test('paste import: clipboard keys are shown masked, saved after one confirmation, with no value popup', async () => {
  const f = fixture({ clip: `OPEN_AI_KEY ${OPENAI}\nSTRIPE_KEY=whsec_short`, choices: ['Save and clear the clipboard'] })
  const r = await f.vault.admin.importKeys('A', 'alpha')
  assert.deepEqual(r, { ok: true, saved: ['OPEN_AI_KEY', 'STRIPE_KEY'], skipped: [], ignored: 0 })
  assert.equal(f.asked.length, 0, 'the private value popup is not needed')
  assert.equal(f.secrets.get('p/A/OPEN_AI_KEY'), OPENAI)
  assert.equal(f.clip.cleared, 1, 'the clipboard is cleared when asked')
  const shown = f.chosen[0].message
  assert.match(shown, /OPEN_AI_KEY +••••••TAIL99/)
  assert.match(shown, /STRIPE_KEY +••••••••/)
  assert.ok(!shown.includes(OPENAI) && !shown.includes('whsec_short'), 'no full value is ever shown')
  assert.match(shown, /Usual names: OPEN_AI_KEY is usually OPENAI_API_KEY/)
  assert.deepEqual(f.chosen[0].choices, ['Save and clear the clipboard', 'Save', 'Save with the usual names and clear the clipboard', 'Save with the usual names', 'Cancel'])
  const log = await f.vault.admin.audit('A')
  assert.deepEqual(log.map((e) => e.outcome), ['imported', 'imported'])
  assertJson(log, 'audit')
  assertJson(await f.vault.admin.overview(), 'overview')
})

test('paste import: usual names are applied only when chosen, and Save leaves the clipboard alone', async () => {
  const f = fixture({ clip: `OPEN_AI_KEY ${OPENAI}`, choices: ['Save with the usual names'] })
  const r = await f.vault.admin.importKeys('A', 'alpha')
  assert.deepEqual(r, { ok: true, saved: ['OPENAI_API_KEY'], skipped: [], ignored: 0 })
  assert.equal(f.clip.cleared, 0)
  const plain = fixture({ clip: `OPEN_AI_KEY ${OPENAI}`, choices: ['Save'] })
  assert.deepEqual((await plain.vault.admin.importKeys('A', 'alpha') as { saved: string[] }).saved, ['OPEN_AI_KEY'])
})

test('paste import: existing keys are skipped, cancelling saves nothing, and an all-existing paste says so', async () => {
  const f = fixture({ clip: 'ONE=value-one-111\nTWO=value-two-222\nbad line here\nBAD', choices: ['Cancel', 'Save'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'ONE' }))
  const cancelled = await f.vault.admin.importKeys('A', 'alpha')
  assert.deepEqual(cancelled, { ok: false, error: 'Cancelled.', declined: true })
  assert.equal(f.secrets.has('p/A/TWO'), false)
  assert.match(f.chosen[0].message, /Already saved, skipped: ONE/)
  assert.match(f.chosen[0].message, /2 line\(s\) ignored/)
  const done = await f.vault.admin.importKeys('A', 'alpha')
  assert.deepEqual(done, { ok: true, saved: ['TWO'], skipped: ['ONE'], ignored: 2 })
  f.clip.text = 'ONE=value-nine-999'
  const again = await f.vault.admin.importKeys('A', 'alpha')
  assert.equal(again.ok, false)
  assert.match((again as { error: string }).error, /already saved/)
  assert.equal(f.secrets.get('p/A/ONE'), SECRET, 'an existing value is never overwritten by a paste')
})

test('paste import: an empty or unreadable clipboard falls back to a private one-line paste box', async () => {
  const f = fixture({ clip: new Error('pasteboard unavailable'), answer: 'TYPED_KEY typed-value-123', choices: ['Save'] })
  const r = await f.vault.admin.importKeys('A', 'alpha')
  assert.deepEqual(r, { ok: true, saved: ['TYPED_KEY'], skipped: [], ignored: 0 })
  assert.match(f.asked[0], /clipboard has no key/)
  assert.deepEqual(f.chosen[0].choices, ['Save', 'Cancel'], 'there is nothing to clear when the text was typed')
  const none = fixture({ answer: null })
  assert.deepEqual(await none.vault.admin.importKeys('A', 'alpha'), { ok: false, error: 'Cancelled.', declined: true })
  const junk = fixture({ clip: 'just words', answer: 'more words' })
  const bad = await junk.vault.admin.importKeys('A', 'alpha')
  assert.equal(bad.ok, false)
  assert.match((bad as { error: string }).error, /Nothing to import/)
})

test('paste import is panel-only: there is no import on the agent socket', async () => {
  const f = fixture({ clip: 'X=value-x-111', choices: ['Save'] })
  const r = await f.vault.handle({ op: 'import', cwd: A } as unknown as Request)
  assert.equal(r.ok, false)
  assert.equal(f.secrets.size, 0)
})

test('the scan operation answers with kinds only and refuses oversized text', async () => {
  const f = fixture()
  const key = `ghp_${'A'.repeat(36)}`
  const r = await f.vault.handle({ op: 'scan', text: `here is ${key}` } as unknown as Request)
  assert.deepEqual(r, { ok: true, found: [{ id: 'github-pat', label: 'GitHub personal access token', state: 'valid' }], offered: false })
  assert.ok(!JSON.stringify(r).includes('AAAA'))
  assert.deepEqual(await f.vault.handle({ op: 'scan', text: 'nothing to see' } as unknown as Request), { ok: true, found: [], offered: false })
  assert.equal((await f.vault.handle({ op: 'scan', text: 'x'.repeat(300_000) } as unknown as Request)).ok, false)
  assert.equal((await f.vault.handle({ op: 'scan', text: 5 } as unknown as Request)).ok, false)
})

const CAUGHT = `sk-ant-api03-${'B'.repeat(86)}9QRSTUV` + 'AA' // the documented shape: 93 characters, then AA
const scan = (f: ReturnType<typeof fixture>, text: string, over: Record<string, unknown> = {}) =>
  f.vault.handle({ op: 'scan', text, capture: true, cwd: A, agent: 'chat guard', ...over } as unknown as Request)

test('a caught key is blocked at once, and saved only after the person confirms in a dialog', async () => {
  const f = fixture({ choices: ['Save to the vault'] })
  const r = await scan(f, `please use ${CAUGHT} for the proxy`)
  assert.deepEqual(r, { ok: true, found: [{ id: 'anthropic-api', label: 'Anthropic API key', state: 'valid' }], offered: true })
  assert.ok(!JSON.stringify(r).includes('BBBBBB'), 'the answer to the hook never holds the key')
  assert.equal(f.secrets.size, 0, 'nothing is saved before the dialog is answered')
  await f.vault.idle()
  assert.equal(f.secrets.get('p/A/ANTHROPIC_API_KEY'), CAUGHT)
  assert.match(f.chosen[0].message, /ANTHROPIC_API_KEY +••••••STUVAA +\(Anthropic API key\)/)
  assert.ok(!f.chosen[0].message.includes(CAUGHT), 'the dialog shows only the masked ending')
  assert.deepEqual(f.chosen[0].choices, ['Save to the vault', 'Save under a different name…', 'Do not save'])
  assert.deepEqual(f.notices, ['Saved ANTHROPIC_API_KEY to alpha. Refer to it by name in chat.'])
  assert.deepEqual(f.savedEvents, ['A/ANTHROPIC_API_KEY'], 'the panel is told which project received the key')
  const log = await f.vault.admin.audit('A')
  assert.deepEqual(log.map((e) => [e.name, e.outcome, e.agent]), [['ANTHROPIC_API_KEY', 'captured', 'chat guard']])
  assertJson(log, 'audit')
})

test('the name written next to the key is used, a different name can be chosen, and declining saves nothing', async () => {
  const named = fixture({ choices: ['Save to the vault'] })
  await scan(named, `STAGING_KEY=${CAUGHT}`)
  await named.vault.idle()
  assert.equal(named.secrets.has('p/A/STAGING_KEY'), true)

  const spaced = fixture({ choices: ['Save to the vault'] })
  await scan(spaced, `MY_CLAUDE_KEY ${CAUGHT}`)
  await spaced.vault.idle()
  assert.equal(spaced.secrets.has('p/A/MY_CLAUDE_KEY'), true)

  const renamed = fixture({ choices: ['Save under a different name…'], name: 'my proxy key' })
  await scan(renamed, `${CAUGHT}`)
  await renamed.vault.idle()
  assert.equal(renamed.secrets.has('p/A/MY_PROXY_KEY'), true)

  for (const choices of [['Do not save'], [null]] as (string | null)[][]) {
    const none = fixture({ choices })
    assert.equal(((await scan(none, CAUGHT)) as { offered: boolean }).offered, true)
    await none.vault.idle()
    assert.equal(none.secrets.size, 0)
    assert.deepEqual(none.notices, [])
  }
})

test('saving is off when the setting is off, outside a project, or without the capture flag', async () => {
  const off = fixture({ saveCaught: false, choices: ['Save to the vault'] })
  assert.equal(((await scan(off, CAUGHT)) as { offered: boolean }).offered, false)
  assert.equal(off.chosen.length, 0)
  assert.equal(((await scan(fixture(), CAUGHT, { cwd: '/elsewhere' })) as { offered: boolean }).offered, false)
  const plain = await fixture().vault.handle({ op: 'scan', text: CAUGHT, cwd: A } as unknown as Request)
  assert.equal((plain as { offered: boolean }).offered, false)
  assert.equal(((await scan(fixture(), 'a perfectly ordinary message about tests')) as { found: unknown[] }).found.length, 0)
})

test('one save dialog at a time, and the same key sent again after it closes is offered again', async () => {
  const f = fixture({ choices: ['Do not save', 'Do not save'] })
  assert.equal(((await scan(f, CAUGHT)) as { offered: boolean }).offered, true)
  const during = (await scan(f, `again ${CAUGHT}`)) as { offered: boolean; reason?: string }
  assert.equal(during.offered, false, 'a dialog is already open')
  assert.match(during.reason ?? '', /already open/)
  await f.vault.idle()
  const soon = (await scan(f, CAUGHT)) as { offered: boolean; reason?: string }
  assert.equal(soon.offered, false, 'right after a dialog closes, the next one waits')
  assert.match(soon.reason ?? '', /just shown/)
  f.advance(31_000)
  assert.equal(((await scan(f, CAUGHT)) as { offered: boolean }).offered, true, 'after the pause, the same key is offered again')
  await f.vault.idle()
  assert.equal(f.chosen.length, 2)
})

test('an existing key is flagged in the dialog, and several keys are saved together', async () => {
  const f = fixture({ choices: ['Save all to the vault'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'ANTHROPIC_API_KEY' }))
  const gh = `ghp_${'C'.repeat(36)}`
  await scan(f, `${CAUGHT} and ${gh}`)
  await f.vault.idle()
  assert.match(f.chosen[0].message, /ANTHROPIC_API_KEY.*already saved: would replace it/)
  assert.deepEqual(f.chosen[0].choices, ['Save all to the vault', 'Do not save'])
  assert.equal(f.secrets.get('p/A/ANTHROPIC_API_KEY'), CAUGHT)
  assert.equal(f.secrets.get('p/A/GITHUB_TOKEN'), gh)
})

test('a string that only starts like a key is ignored: no block, no dialog', async () => {
  const odd = `sk-ant-api03-${'D'.repeat(120)}`
  const f = fixture({ choices: ['Save to the vault'] })
  const r = await scan(f, `here ${odd}`)
  assert.deepEqual(r, { ok: true, found: [], offered: false })
  assert.equal(f.chosen.length, 0)
  assert.equal(f.secrets.size, 0)
  assert.equal(((await scan(fixture(), 'ghp_ is the prefix GitHub uses')) as { offered: boolean }).offered, false, 'a bare prefix is not a key')
})

test('the save dialog waits five minutes, says what it does in the log, and never logs a key', async () => {
  const f = fixture({ choices: ['Save to the vault'] })
  await scan(f, `STAGING_KEY=${CAUGHT}`)
  await f.vault.idle()
  assert.equal((f.chosen[0] as unknown as { timeoutMs: number }).timeoutMs, 300_000)
  const log = f.logs.join('\n')
  assert.match(log, /capture: asking about 1 key\(s\) for project alpha: STAGING_KEY \(Anthropic API key\)/)
  assert.match(log, /capture: answer: Save to the vault/)
  assert.match(log, /capture: saved STAGING_KEY/)
  assert.ok(!log.includes('BBBBBB') && !log.includes(CAUGHT.slice(-12)), 'no part of the key is ever logged')

  const closed = fixture({ choices: [null] })
  await scan(closed, CAUGHT)
  await closed.vault.idle()
  assert.match(closed.logs.join('\n'), /answer: none \(closed or timed out\)/)

  const badName = fixture({ choices: ['Save under a different name…'], name: '9 lives' })
  await scan(badName, CAUGHT)
  await badName.vault.idle()
  assert.equal(badName.secrets.size, 0)
  assert.match(badName.notices[0], /not a valid variable name/, 'a bad name is explained, not silently dropped')
})

test('the save dialog carries structured content for the native alert: masked, never the key, and a Replace button for an existing name', async () => {
  const f = fixture({ choices: ['Do not save', 'Do not save'] })
  await scan(f, `STAGING_KEY=${CAUGHT}`)
  await f.vault.idle()
  const first = f.chosen[0] as unknown as { choices: string[]; rich: { heading: string; items: { name: string; detail: string; note?: string }[]; footer: string } }
  assert.equal(first.rich.heading, 'A key was submitted')
  assert.deepEqual(first.rich.items, [{ name: 'STAGING_KEY', detail: '••••••STUVAA   Anthropic API key' }])
  assert.equal(first.rich.footer, 'Save it to alpha?')
  assert.deepEqual(first.choices, ['Save to the vault', 'Save under a different name…', 'Do not save'])
  assert.ok(!JSON.stringify(first.rich).includes(CAUGHT) && !JSON.stringify(first.rich).includes('BBBBBB'))

  await f.vault.handle(req({ op: 'request', cwd: A, name: 'STAGING_KEY' }))
  f.advance(31_000)
  await scan(f, `STAGING_KEY=${CAUGHT}`, { text: `STAGING_KEY=${CAUGHT}` })
  await f.vault.idle()
  const again = f.chosen[1] as unknown as { choices: string[]; rich: { items: { note?: string }[] } }
  assert.equal(again.choices[0], 'Replace the saved key')
  assert.equal(again.rich.items[0].note, 'Already saved: saving replaces it')
})

test('choosing Replace in the dialog replaces the saved value', async () => {
  const f = fixture({ choices: ['Replace the saved key'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'ANTHROPIC_API_KEY' }))
  assert.equal(f.secrets.get('p/A/ANTHROPIC_API_KEY'), SECRET)
  await scan(f, CAUGHT)
  await f.vault.idle()
  assert.equal(f.secrets.get('p/A/ANTHROPIC_API_KEY'), CAUGHT)
  assert.deepEqual((await f.vault.admin.audit('A')).map((e) => e.action).slice(0, 1), ['replace'])
})

test('only an exact save choice saves: Deny, a stray word, or an empty answer never does', async () => {
  for (const answer of ['Deny', 'Cancel', 'deny', 'Save', 'Save to the vault please', '', 'Do not save', null]) {
    const f = fixture({ choices: [answer] })
    await scan(f, CAUGHT)
    await f.vault.idle()
    assert.equal(f.secrets.size, 0, `“${answer}” must not save`)
    assert.deepEqual(f.notices, [])
  }
  const yes = fixture({ choices: ['Save to the vault'] })
  await scan(yes, CAUGHT)
  await yes.vault.idle()
  assert.equal(yes.secrets.size, 1, 'the real save choice still saves')
})

test('hook calls that arrive together open one dialog, not one each', async () => {
  const f = fixture({ choices: ['Do not save'] })
  const results = (await Promise.all([scan(f, CAUGHT), scan(f, CAUGHT), scan(f, `again ${CAUGHT}`)])) as { offered: boolean; reason?: string }[]
  assert.equal(results.filter((r) => r.offered).length, 1, 'exactly one of three simultaneous calls opens a dialog')
  assert.ok(results.filter((r) => !r.offered).every((r) => /already open/.test(r.reason ?? '')))
  await f.vault.idle()
  assert.equal(f.chosen.length, 1, 'one dialog was shown')

  const off = fixture({ saveCaught: false })
  const none = (await Promise.all([scan(off, CAUGHT), scan(off, CAUGHT)])) as { offered: boolean }[]
  assert.ok(none.every((r) => !r.offered))
  {
    const again = fixture({ choices: ['Do not save'] })
    assert.equal(((await scan(again, CAUGHT, { cwd: '/elsewhere' })) as { offered: boolean }).offered, false)
    assert.equal(((await scan(again, CAUGHT)) as { offered: boolean }).offered, true, 'a call that opened no dialog gives the slot back')
    await again.vault.idle()
  }
})

function web(reply: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => { status: number; headers?: Record<string, string>; body?: string }) {
  const sent: { url: string; method: string; headers: Record<string, string>; body?: string }[] = []
  const fetch: VaultDeps['fetch'] = async (url, init) => {
    sent.push({ url, method: init.method, headers: init.headers, body: init.body })
    const r = reply(url, init)
    const bytes = new TextEncoder().encode(r.body ?? '')
    let done = false
    return {
      status: r.status,
      statusText: r.status === 200 ? 'OK' : 'Other',
      headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null },
      body: { getReader: () => ({ read: async () => (done ? { done: true } : ((done = true), { done: false, value: bytes })), cancel: async () => {} }) }
    }
  }
  return { sent, fetch }
}

const API = 'https://api.example.com/v1/models'
const ask = (extra: object = {}) => req({ op: 'http', cwd: A, name: 'TOKEN', url: API, ...extra } as Request)

test('a web request adds the key, asks once per new site, and masks the answer', async () => {
  const w = web(() => ({ status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'a=b' }, body: `{"echo":"${SECRET}","rev":"${[...SECRET].reverse().join('')}"}` }))
  const f = fixture({ fetch: w.fetch, choices: ['Always allow api.example.com for this key'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const r = (await f.vault.handle(ask())) as { ok: true; status: number; body: string; headers: Record<string, string> }
  assert.equal(r.ok, true)
  assert.equal(r.status, 200)
  assert.equal(w.sent[0].headers.Authorization, `Bearer ${SECRET}`)
  assert.ok(!JSON.stringify(r).includes(SECRET) && !JSON.stringify(r).includes([...SECRET].reverse().join('')), 'neither form of the key comes back')
  assert.match(r.body, /\[hidden:TOKEN\]/)
  assert.deepEqual(Object.keys(r.headers), ['content-type'], 'cookies and unknown headers stay here')
  assert.match(f.chosen[0].message, /TOKEN to api\.example\.com/)
  assert.equal(((await f.vault.handle(ask())) as { ok: boolean }).ok, true)
  assert.equal(f.chosen.length, 1, 'an approved site is not asked about again')
  const [view] = await f.vault.admin.overview()
  assert.deepEqual(view.keys[0].hosts, ['api.example.com'])
  assertJson(view, 'overview')
  await f.vault.admin.setKeyHosts('A', 'TOKEN', [])
  assert.deepEqual((await f.vault.admin.overview())[0].keys[0].hosts, [])
})

test('a web request: denied by the owner, nothing is sent', async () => {
  const w = web(() => ({ status: 200 }))
  const f = fixture({ fetch: w.fetch, choices: ['Deny'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const r = await f.vault.handle(ask())
  assert.equal(r.ok, false)
  assert.equal(w.sent.length, 0)
  const noAnswer = fixture({ fetch: w.fetch })
  await noAnswer.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  assert.equal((await noAnswer.vault.handle(ask())).ok, false)
  assert.equal(w.sent.length, 0)
})

test('a web request only reaches public https sites, with no credentials from the agent', async () => {
  const w = web(() => ({ status: 200 }))
  const f = fixture({ fetch: w.fetch, choices: ['Allow once', 'Allow once', 'Allow once', 'Allow once', 'Allow once', 'Allow once'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  for (const url of ['http://api.example.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.1.2.3/x', 'https://169.254.169.254/latest', 'https://2130706433/', 'https://[::1]/', 'https://[fe81::1]/', 'https://[febf::1]/', 'https://u:p@api.example.com/', 'ftp://x.com/', 'nonsense']) {
    assert.equal((await f.vault.handle(ask({ url }))).ok, false, url)
  }
  for (const headers of [{ Authorization: 'Bearer x' }, { cookie: 'a=b' }, { Host: 'evil.com' }, { 'X-A': 'a\nb: c' }]) {
    assert.equal((await f.vault.handle(ask({ headers }))).ok, false, JSON.stringify(headers))
  }
  assert.equal((await f.vault.handle(ask({ method: 'TRACE' }))).ok, false)
  assert.equal((await f.vault.handle(ask({ body: 'x' }))).ok, false, 'a GET has no body')
  assert.equal((await f.vault.handle(ask({ auth: { type: 'header', header: 'Authorization' } }))).ok, false)
  assert.equal(w.sent.length, 0)
  assert.equal(f.chosen.length, 0, 'bad requests never reach the owner')
})

test('a web request sends the key as a named header or basic auth', async () => {
  const w = web(() => ({ status: 201 }))
  const f = fixture({ fetch: w.fetch, choices: ['Always allow api.example.com for this key'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.handle(ask({ method: 'POST', body: '{"a":1}', headers: { 'Content-Type': 'application/json' }, auth: { type: 'header', header: 'x-api-key' } }))
  assert.equal(w.sent[0].headers['x-api-key'], SECRET)
  assert.equal(w.sent[0].headers.Authorization, undefined)
  assert.equal(w.sent[0].body, '{"a":1}')
  await f.vault.handle(ask({ auth: { type: 'basic', username: 'me' } }))
  assert.equal(w.sent[1].headers.Authorization, `Basic ${Buffer.from(`me:${SECRET}`).toString('base64')}`)
})

test('the key follows a redirect on the same site only', async () => {
  const w = web((url) => (url === API ? { status: 302, headers: { location: '/v1/other' } } : url.endsWith('/other') ? { status: 307, headers: { location: 'https://evil.example.org/steal' } } : { status: 200 }))
  const f = fixture({ fetch: w.fetch, choices: ['Always allow api.example.com for this key'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const r = (await f.vault.handle(ask())) as { ok: true; status: number; headers: Record<string, string> }
  assert.deepEqual(w.sent.map((s) => s.url), [API, 'https://api.example.com/v1/other'], 'no request went to the other site')
  assert.equal(r.status, 307)
  assert.equal(r.headers.location, 'https://evil.example.org/steal')
})

test('a key with a command allowlist, an expired key and approve-on-use are respected by web requests', async () => {
  const w = web(() => ({ status: 200 }))
  const f = fixture({ fetch: w.fetch, choices: ['Always allow api.example.com for this key', 'Deny'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { allow: [{ executable: 'curl', args: ['...'] }] })
  assert.match(((await f.vault.handle(ask())) as { error: string }).error, /command allowlist/)
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'every' })
  assert.equal((await f.vault.handle(ask())).ok, true, 'the first answer approves both the site and this use')
  assert.equal((await f.vault.handle(ask())).ok, false, 'approve on use asks again, and the answer was Deny')
  assert.equal(w.sent.length, 1)
  await f.vault.admin.setKeyOverride('A', 'TOKEN', {})
  await f.vault.admin.setExpiry('A', 'TOKEN', f.now() - 1)
  assert.match(((await f.vault.handle(ask())) as { error: string }).error, /expired/)
})

test('a web request is logged by site, never by address or key', async () => {
  const w = web(() => ({ status: 200 }))
  const f = fixture({ fetch: w.fetch, choices: ['Allow once'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.handle(ask({ url: `${API}?secret=abc` }))
  const events = (await f.vault.admin.audit('A')) as AuditEvent[]
  const e = events.find((x) => x.action === 'http')
  assert.equal(e?.site, 'api.example.com')
  assert.equal(e?.outcome, 'GET 200')
  assert.ok(!JSON.stringify(events).includes('abc') && !JSON.stringify(events).includes(SECRET))
})

test('inspect also says how a key is guarded', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'hour', allow: [{ executable: 'curl', args: ['...'] }] })
  const r = (await f.vault.handle(req({ op: 'inspect', cwd: A, name: 'TOKEN' }))) as Record<string, unknown>
  assert.equal(r.approval, 'hour')
  assert.match(String(r.allow), /curl/)
  assert.equal(r.audit, true)
  assert.deepEqual(r.hosts, [])
  assertJson(r, 'inspect')
  assert.ok(!JSON.stringify(r).includes(SECRET))
})

test('hook status and the redaction self-test need no project, and the self-test passes through the real command path', async () => {
  const f = fixture({ realRun: true })
  const status = (await f.vault.handle({ op: 'status' })) as { ok: true; agents: { agent: string; guard: boolean }[] }
  assert.equal(status.ok, true)
  assert.deepEqual(status.agents.map((a) => `${a.agent}:${a.guard}`), ['claude:true', 'codex:false'])
  const r = (await f.vault.handle({ op: 'selftest' })) as { ok: true; passed: boolean; leaked: string[]; checked: string[] }
  assert.equal(r.passed, true, `leaked: ${r.leaked}`)
  assert.deepEqual(r.checked, ['plain', 'reversed', 'base64', 'hex', 'spaced'])
  assert.equal(f.secrets.size, 0, 'no saved key is involved')
  // A masker that hides nothing must fail the test.
  const broken = fixture()
  broken.vault.handle // the mocked run prints no key, so only a leaking run can fail; check the leak detector itself:
  const leaky = createVault({ ...({} as VaultDeps), hardenedMasking: async () => true, run: async (o) => ({ code: 0, output: `plain: ${o.values.SELFTEST}\n` }), agentSetup: async () => [], saveCaught: async () => true })
  const bad = (await leaky.handle({ op: 'selftest' })) as { passed: boolean; leaked: string[] }
  assert.equal(bad.passed, false)
  assert.deepEqual(bad.leaked, ['plain'])
})

test('a key with an allowlist runs a program found on a safe PATH, in a short fixed environment', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { allow: [{ executable: 'ls', args: ['...'] }] })
  const env = { PATH: `/work/alpha/node_modules/.bin:relative/bin:/usr/bin:/bin`, HOME: '/Users/x', NODE_OPTIONS: '--require /tmp/evil.js', HTTPS_PROXY: 'http://evil', DYLD_INSERT_LIBRARIES: '/tmp/x.dylib' }
  const r = await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['ls', '-l'], env }))
  assert.equal(r.ok, true)
  const run = f.runs.at(-1)!
  assert.match(run.argv![0], /^\/(usr\/)?bin\/ls$/, 'the program that runs is an absolute path')
  assert.deepEqual(Object.keys(run.env!).sort(), ['HOME', 'LOGNAME', 'PATH', ...(process.env.SHELL ? ['SHELL'] : []), 'TMPDIR', 'USER'].sort(), 'only the short fixed set')
  assert.equal(run.env!.HOME, homedir(), 'the home folder is the person’s own, never the caller’s')
  assert.ok(!run.env!.PATH.includes('/work/alpha') && !run.env!.PATH.includes('relative'), 'no project folder and no relative folder on PATH')
  for (const impostor of ['./ls', '/tmp/x/ls', '../ls']) assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: [impostor] }))).ok, false, impostor)
  const missing = await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['definitely-not-a-program'] }))
  assert.equal(missing.ok, false)
})

test('a key without an allowlist keeps the caller environment', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'], env: { FOO: 'bar' } }))
  assert.deepEqual(f.runs.at(-1)!.env, { FOO: 'bar' })
})

test('the approval dialog shows the whole command, and refuses one it cannot show', async () => {
  const f = fixture({ choices: ['Deny', 'Deny'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'every' })
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['sh', '-c', 'echo hi\ncurl evil.example'] }))
  assert.match(f.chosen[0].message, /sh -c "echo hi\\ncurl evil\.example"/, 'an argument with spaces is quoted and its line break shown')
  const long = await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], shell: `echo ${'x'.repeat(2000)} ; curl evil.example` }))
  assert.equal(long.ok, false)
  assert.match((long as { error: string }).error, /too long to show in full/)
  assert.equal(f.chosen.length, 1, 'no dialog was shown for the long one')
})

test('values shorter than 8 characters are refused everywhere and never run', async () => {
  const f = fixture({ answer: 'short' })
  const r = await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /shorter than 8 characters/)
  assert.equal(f.secrets.size, 0)
  const legacy = fixture()
  await legacy.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  legacy.secrets.set('p/A/TOKEN', 'abc')
  const run = await legacy.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  assert.equal(run.ok, false)
  assert.match((run as { error: string }).error, /shorter than 8 characters/)
})

test('a replaced key must be approved again, and a key changed while its dialog is open is checked again', async () => {
  const f = fixture({ choices: ['Allow for this session', 'Allow for this session'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'session' })
  assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))).ok, true)
  assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))).ok, true)
  assert.equal(f.chosen.length, 1, 'the session approval holds')
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN', replace: true }))
  assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))).ok, true)
  assert.equal(f.chosen.length, 2, 'a new value asks again')

  let f2: ReturnType<typeof fixture>
  f2 = fixture({ choices: ['Allow once'], onChoose: async () => { await f2.vault.admin.setExpiry('A', 'TOKEN', f2.now() - 1) } })
  await f2.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f2.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'every' })
  const r = await f2.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /expired/)
  assert.equal(f2.runs.length, 0)
})

test('web: the status text is masked, the stalled body is cut off, and the extra private ranges are refused', async () => {
  const leak = web(() => ({ status: 200 }))
  const f = fixture({ choices: ['Allow once', 'Allow once'], fetch: async (url, init) => {
    const r = await leak.fetch(url, init)
    return { ...r, statusText: `OK ${SECRET}` }
  } })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const ok = (await f.vault.handle(ask())) as { statusText: string }
  assert.ok(!JSON.stringify(ok).includes(SECRET), 'the key in the status line is hidden')
  assert.match(ok.statusText, /\[hidden:TOKEN\]/)

  const never = fixture({ choices: ['Allow once'], fetch: async (_url, init) => ({
    status: 200, statusText: 'OK', headers: { get: () => null },
    body: { getReader: () => ({ read: () => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))), cancel: async () => {} }) }
  }) })
  await never.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 5)) as typeof setTimeout
  try {
    const stalled = await never.vault.handle(ask())
    assert.equal(stalled.ok, false)
    assert.match((stalled as { error: string }).error, /stopped answering/)
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  const f3 = fixture({ choices: ['Allow once'], fetch: web(() => ({ status: 200 })).fetch })
  await f3.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  for (const url of ['https://100.64.0.1/x', 'https://100.127.255.1/x', 'https://localhost./x', 'https://foo.localhost./x']) assert.equal((await f3.vault.handle(ask({ url }))).ok, false, url)
})

test('a recognized key written before another key is never taken as its name', () => {
  const aws = 'AKIAIOSFODNN7EXAMPLE'
  const found = findKeys(`${aws}: ${'ghp_' + 'D'.repeat(36)}`)
  assert.ok(found.length >= 1)
  for (const k of found) assert.ok(k.name === undefined || !/AKIA/.test(k.name), 'the key ID is not used as a name')
  assert.equal(findKeys(`STAGING_KEY=${'ghp_' + 'D'.repeat(36)}`)[0].name, 'STAGING_KEY')
})

test('the socket folder is made private even when it already existed with open permissions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sv-dir-'))
  chmodSync(dir, 0o755)
  const server = await listen(join(dir, 'sock'), async () => ({ ok: true }), () => {})
  try {
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(join(dir, 'sock')).mode & 0o777, 0o600)
  } finally {
    server.close()
  }
})

// Real processes, real runner: the allowlist's promises checked against what a program actually does.
function realProject(f: ReturnType<typeof fixture>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sv-real-')))
  f.workspaces.push({ projectId: 'R', project: 'real', path: dir })
  return dir
}
const script = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755) }

test('allowlist with real programs: a planted program on PATH never stands in for an allowed one', async () => {
  const f = fixture({ realRun: true })
  const dir = realProject(f)
  const marker = join(dir, 'planted-ran')
  script(join(dir, 'ls'), `echo planted > "${marker}"`)
  await f.vault.handle(req({ op: 'request', cwd: dir, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('R', 'TOKEN', { allow: [{ executable: 'ls', args: ['...'] }] })
  const hijacked = { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME }
  const r = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['ls', dir], env: hijacked }))) as { ok: boolean; output: string; code: number }
  assert.equal(r.ok, true)
  assert.equal(r.code, 0)
  assert.equal(existsSync(marker), false, 'the planted ls did not run')
  assert.ok(r.output.includes('ls'), 'the real ls listed the folder, including the planted file')
  for (const impostor of ['./ls', `${dir}/ls`]) assert.equal((await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: [impostor, dir] }))).ok, false, impostor)
  assert.equal(existsSync(marker), false)
})

test('allowlist with real programs: the caller environment cannot change what an allowed program does', async () => {
  const f = fixture({ realRun: true })
  const dir = realProject(f)
  const evil = join(dir, 'evil.cjs')
  const marker = join(dir, 'evil-ran')
  writeFileSync(evil, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`)
  await f.vault.handle(req({ op: 'request', cwd: dir, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('R', 'TOKEN', { allow: [{ executable: 'node', args: ['...'] }, { executable: 'env', args: [] }] })
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_OPTIONS: `--require ${evil}`, HTTPS_PROXY: 'http://evil.example', FOO_TOKEN: 'caller-secret-value' }
  const node = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['node', '-e', 'console.log("ran")'], env }))) as { ok: boolean; output: string }
  assert.equal(node.ok, true, JSON.stringify(node))
  assert.match(node.output, /ran/)
  assert.equal(existsSync(marker), false, 'NODE_OPTIONS from the caller was not honoured')
  const dump = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['env'], env }))) as { ok: boolean; output: string }
  assert.equal(dump.ok, true)
  assert.ok(!/NODE_OPTIONS|HTTPS_PROXY|FOO_TOKEN|caller-secret-value/.test(dump.output), 'none of the caller variables reached the program')
  assert.match(dump.output, /TOKEN=\[hidden:TOKEN\]/, 'the key is in its environment, and masked on the way out')
  assert.ok(!dump.output.includes(SECRET))
})

test('without an allowlist the caller environment is kept, so ordinary commands find their tools', async () => {
  const f = fixture({ realRun: true })
  const dir = realProject(f)
  await f.vault.handle(req({ op: 'request', cwd: dir, name: 'TOKEN' }))
  const r = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['env'], env: { PATH: process.env.PATH, FOO_VAR: 'kept' } }))) as { output: string }
  assert.match(r.output, /FOO_VAR=kept/)
})

test('allowlist with real programs: a folder the agent made on PATH is not trusted, wherever it is', async () => {
  const f = fixture({ realRun: true })
  const dir = realProject(f)
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'sv-plant-')))
  const marker = join(elsewhere, 'planted-ran')
  script(join(elsewhere, 'ls'), `echo planted > "${marker}"`)
  await f.vault.handle(req({ op: 'request', cwd: dir, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('R', 'TOKEN', { allow: [{ executable: 'ls', args: ['...'] }] })
  const r = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['ls', elsewhere], env: { PATH: `${elsewhere}:${process.env.PATH}` } }))) as { ok: boolean; output: string }
  assert.equal(r.ok, true)
  assert.equal(existsSync(marker), false, 'the planted program outside the project did not run')
  assert.ok(r.output.includes('ls'), 'the real ls listed the folder')
})

test('a web request refused before anything is sent is still recorded, by site only', async () => {
  const w = web(() => ({ status: 200 }))
  const f = fixture({ fetch: w.fetch })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.handle(ask({ url: 'http://example.com/secret/path?token=abc' }))
  await f.vault.handle(ask({ url: 'https://localhost/admin' }))
  await f.vault.handle(ask({ url: 'not an address' }))
  await f.vault.handle(ask({ method: 'TRACE' }))
  const events = (await f.vault.admin.audit('A')) as AuditEvent[]
  const refused = events.filter((e) => e.action === 'denied')
  assert.deepEqual(refused.map((e) => [e.outcome, e.site ?? '']), [['method refused', 'api.example.com'], ['address refused', ''], ['address refused', 'localhost'], ['address refused', 'example.com']])
  assert.ok(!JSON.stringify(events).includes('secret/path') && !JSON.stringify(events).includes('token=abc') && !JSON.stringify(events).includes('admin'), 'no path or query is recorded')
  assert.equal(w.sent.length, 0)
})

test('an approval belongs to the key as it was when the dialog opened: replace it meanwhile and the answer is dropped', async () => {
  let f: ReturnType<typeof fixture>
  f = fixture({ choices: ['Allow for this session', 'Allow once'], onChoose: async () => { if (f.chosen.length === 0) await f.vault.admin.save('A', 'alpha', 'TOKEN', true) } })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'session' })
  const r = await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /changed while this was waiting/)
  assert.equal(f.runs.length, 0, 'nothing ran')
  const again = await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  assert.equal(again.ok, true)
  assert.equal(f.chosen.length, 2, 'the dropped answer left no session approval behind')
})

test('a site approval belongs to the key as it was when the dialog opened', async () => {
  const w = web(() => ({ status: 200 }))
  let f: ReturnType<typeof fixture>
  f = fixture({ fetch: w.fetch, choices: ['Always allow api.example.com for this key'], onChoose: async () => { await f.vault.admin.save('A', 'alpha', 'TOKEN', true) } })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const r = await f.vault.handle(ask())
  assert.equal(r.ok, false)
  assert.equal(w.sent.length, 0)
  assert.deepEqual((await f.vault.admin.overview())[0].keys[0].hosts, [], 'the replacement key did not inherit the site')
})

test('a key replaced in the same millisecond as the dialog still cannot inherit its answer, and a policy turned on meanwhile is seen', async () => {
  let f: ReturnType<typeof fixture>
  f = fixture({ choices: ['Always allow these arguments', 'Deny'], onChoose: async () => { if (f.chosen.length === 0) await f.vault.admin.save('A', 'alpha', 'TOKEN', true) } })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'every' })
  const r = await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  assert.equal(r.ok, false)
  const meta = (await f.store.get('meta:A')) as Record<string, { approvedCommands: string[] }>
  assert.deepEqual(meta.TOKEN.approvedCommands, [], 'no command approval attached to the replacement')

})

test('a move between projects that was cut short is finished by the next try', async () => {
  const f = fixture()
  f.workspaces.push({ projectId: 'Z', project: 'zeta', path: '/work/zeta' })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  // Simulate a crash after the copy but before the source was cleaned up: the value is in both places, and both have records.
  const before = (await f.store.get('meta:A')) as Record<string, unknown>
  f.secrets.set('p/Z/TOKEN', f.secrets.get('p/A/TOKEN')!)
  f.store.set('meta:Z', structuredClone(before))
  assert.equal(await f.vault.admin.rebind('A', 'Z'), 1, 'the retry finishes it')
  assert.equal(f.secrets.has('p/A/TOKEN'), false, 'the old copy is gone')
  assert.equal(f.secrets.has('p/Z/TOKEN'), true)
  assert.deepEqual(Object.keys((await f.store.get('meta:A')) as object), [])
})

test('a setting turned on while an approval dialog is open is seen: for another key, and for the global default', async () => {
  let f: ReturnType<typeof fixture>
  f = fixture({ choices: ['Allow once'], onChoose: async () => { await f.vault.admin.setKeyOverride('A', 'SECOND', { approval: 'every' }) } })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'FIRST' }))
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'SECOND' }))
  await f.vault.admin.setKeyOverride('A', 'FIRST', { approval: 'every' })
  const r = await f.vault.handle(req({ op: 'execute', cwd: A, names: ['FIRST', 'SECOND'], argv: ['true'] }))
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /SECOND now needs approval/)
  assert.equal(f.runs.length, 0)

  let g: ReturnType<typeof fixture>
  g = fixture({ choices: ['Allow once'], onChoose: async () => { g.globals.approval = 'every' } })
  await g.vault.handle(req({ op: 'request', cwd: A, name: 'FIRST' }))
  await g.vault.handle(req({ op: 'request', cwd: A, name: 'SECOND' }))
  await g.vault.admin.setKeyOverride('A', 'FIRST', { approval: 'every' })
  const r2 = await g.vault.handle(req({ op: 'execute', cwd: A, names: ['FIRST', 'SECOND'], argv: ['true'] }))
  assert.equal(r2.ok, false, 'the global default changed meanwhile, and SECOND follows it')
  assert.match((r2 as { error: string }).error, /SECOND now needs approval/)
})

test('keys on different settings: the shorter grant is offered and each key keeps to its own, and a grant never satisfies ask-every-time', async () => {
  const f = fixture({ choices: ['Allow for 1 hour', 'Allow once'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'SESSIONKEY' }))
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'HOURKEY' }))
  await f.vault.admin.setKeyOverride('A', 'SESSIONKEY', { approval: 'session' })
  await f.vault.admin.setKeyOverride('A', 'HOURKEY', { approval: 'hour' })
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['SESSIONKEY', 'HOURKEY'], argv: ['true'] }))
  assert.deepEqual(f.chosen[0].choices, ['Allow once', 'Allow for 1 hour', 'Always allow these arguments', 'Deny'], 'only the shorter grant is offered')
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['SESSIONKEY', 'HOURKEY'], argv: ['true'] }))
  assert.equal(f.chosen.length, 1, 'within the hour, no new dialog')
  f.advance(61 * 60 * 1000)
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['SESSIONKEY', 'HOURKEY'], argv: ['true'] }))
  assert.equal(f.chosen.length, 2, 'after the hour, both ask again')

  await f.vault.admin.setKeyOverride('A', 'SESSIONKEY', { approval: 'every' })
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['SESSIONKEY'], argv: ['true'] }))
  assert.equal(f.chosen.length, 3, 'a key changed to ask every time is not satisfied by an earlier grant')
})

test('a value that cannot be written never lets an old approval ride on, and a save cut short does not revive an expired key', async () => {
  const f = fixture({ choices: ['Always allow these arguments'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'every' })
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  type Rec = { rev: string; approvedCommands: string[]; length: number; hint?: string; expiresAt?: number }
  const meta = async () => ((await f.store.get('meta:A')) as Record<string, Rec>).TOKEN
  const before = await meta()
  assert.equal(before.approvedCommands.length, 1)

  f.flags.failSecretSet = true
  await assert.rejects(() => f.vault.admin.save('A', 'alpha', 'TOKEN', true), /refused/)
  f.flags.failSecretSet = false
  const after = await meta()
  assert.notEqual(after.rev, before.rev, 'the version number changed even though the write failed: the store may have taken the value')
  assert.deepEqual(after.approvedCommands, [], 'so the old "always allow" is gone')
  assert.equal(after.length, before.length, 'the record still describes the old value')
  assert.equal(f.secrets.get('p/A/TOKEN'), SECRET)

  // A save interrupted after the first step: the record keeps the old description, expiry included, until the value is confirmed written.
  const expiry = f.now() + 1_000
  await f.vault.admin.setExpiry('A', 'TOKEN', expiry)
  f.advance(5_000)
  let seen: Rec | undefined
  f.flags.onSecretSet = () => void meta().then((m) => { seen = m })
  await f.vault.admin.save('A', 'alpha', 'TOKEN', true)
  await new Promise((resolve) => setTimeout(resolve, 5))
  f.flags.onSecretSet = undefined
  assert.ok(seen, 'the record was read while the value was being written')
  assert.equal(seen!.expiresAt, expiry, 'while the new value is not yet confirmed, the old expiry still stands')
  assert.notEqual(seen!.rev, after.rev, 'under a new version number')
  assert.equal((await meta()).expiresAt, undefined, 'once the value is stored, the expired key is replaced and no longer expired')
})

test('finishing a move that was cut short never deletes an independent record that merely holds the same value', async () => {
  const f = fixture()
  f.workspaces.push({ projectId: 'Z', project: 'zeta', path: '/work/zeta' })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.handle(req({ op: 'request', cwd: '/work/zeta', name: 'TOKEN' }))
  f.secrets.set('p/Z/TOKEN', f.secrets.get('p/A/TOKEN')!)
  await f.vault.admin.setKeyOverride('Z', 'TOKEN', { approval: 'every' })
  assert.equal(await f.vault.admin.rebind('A', 'Z'), 0, 'the two records are different keys, so nothing moves')
  assert.ok(f.secrets.has('p/A/TOKEN'), 'the source key and its settings are kept')
  assert.ok('TOKEN' in ((await f.store.get('meta:A')) as object))
})

test('an allowlist added while an approval dialog is open still restricts the run', async () => {
  let f: ReturnType<typeof fixture>
  f = fixture({ realRun: true, choices: ['Allow once'], onChoose: async () => { await f.vault.admin.setKeyOverride('R', 'TOKEN', { approval: 'every', allow: [{ executable: 'env', args: [] }] }) } })
  const dir = realProject(f)
  await f.vault.handle(req({ op: 'request', cwd: dir, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('R', 'TOKEN', { approval: 'every' })
  const r = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['env'], env: { PATH: process.env.PATH, HOME: process.env.HOME, FOO_VAR: 'should-not-arrive', NODE_OPTIONS: '--no-warnings' } }))) as { ok: boolean; output: string }
  assert.equal(r.ok, true)
  assert.ok(!/FOO_VAR|NODE_OPTIONS/.test(r.output), 'the allowlist added meanwhile gave the run its short fixed environment')
})

test('a grant counts only under the setting it was given for, so a global change to the default cannot leave a longer one in force', async () => {
  const f = fixture({ choices: ['Allow for this session', 'Allow once'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'session' })
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  assert.equal(f.chosen.length, 1)
  await f.vault.admin.setKeyOverride('A', 'TOKEN', {})
  f.globals.approval = 'hour'
  f.advance(2 * 60 * 60 * 1000)
  await f.vault.handle(req({ op: 'execute', cwd: A, names: ['TOKEN'], argv: ['true'] }))
  assert.equal(f.chosen.length, 2, 'the session grant does not satisfy a key that now follows an hour setting')
})

test('a move cut short is not finished over a policy edit made to the source in between', async () => {
  const f = fixture()
  f.workspaces.push({ projectId: 'Z', project: 'zeta', path: '/work/zeta' })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  const before = (await f.store.get('meta:A')) as Record<string, unknown>
  f.secrets.set('p/Z/TOKEN', f.secrets.get('p/A/TOKEN')!)
  f.store.set('meta:Z', structuredClone(before))
  await f.vault.admin.setKeyOverride('A', 'TOKEN', { approval: 'every' })
  assert.equal(await f.vault.admin.rebind('A', 'Z'), 0, 'the records no longer match, so nothing is deleted')
  assert.ok(f.secrets.has('p/A/TOKEN'))
})

const GOOD_KEY = `ghp_${'D'.repeat(36)}`

test('an agent can offer a key it already has: the person decides, the value is never returned, and the log says it was the agent', async () => {
  const f = fixture({ choices: ['Do not save', 'Save to the vault'] })
  const declined = await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))
  assert.equal(declined.ok, false)
  assert.equal(f.secrets.size, 0, 'nothing saved without a yes')
  assert.match(f.chosen[0].message, /GITHUB_TOKEN/)
  assert.match(f.chosen[0].message, /already in the conversation/)
  assert.ok(!f.chosen[0].message.includes(GOOD_KEY), 'the dialog never shows the whole key')

  f.advance(20_000)
  const saved = (await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))) as { ok: boolean; length: number; format: string | null }
  assert.equal(saved.ok, true)
  assert.equal(saved.length, GOOD_KEY.length)
  assert.equal(saved.format, 'GitHub personal access token')
  assert.ok(!JSON.stringify(saved).includes(GOOD_KEY), 'the value is never sent back')
  assert.equal(f.secrets.get('p/A/GITHUB_TOKEN'), GOOD_KEY)
  const events = (await f.vault.admin.audit('A')) as AuditEvent[]
  assert.ok(events.some((e) => e.action === 'request' && e.outcome === 'saved by the agent'))
  assert.ok(events.some((e) => e.action === 'denied' && e.outcome === 'save declined'))
  assert.ok(!JSON.stringify(events).includes(GOOD_KEY))
})

test('replacing a key through an agent says so in the dialog and uses the replace wording', async () => {
  const f = fixture({ choices: ['Replace the saved key'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'GITHUB_TOKEN' }))
  const r = (await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))) as { ok: boolean; replaced: boolean }
  assert.equal(r.ok, true)
  assert.equal(r.replaced, true)
  assert.deepEqual(f.chosen[0].choices, ['Replace the saved key', 'Do not save'])
  assert.match(f.chosen[0].message, /Already saved: saving replaces it/)
})

test('an agent can name a file: the value goes from the file to the vault, the file can be deleted, and a loose file is flagged', async () => {
  const removed: string[] = []
  const identity = { dev: 1, ino: 2, size: GOOD_KEY.length, mtimeMs: 3 }
  const keyFiles = {
    read: (path: unknown) => (path === '/keys/loose' ? { ok: true as const, real: '/keys/loose', text: GOOD_KEY, looseMode: true, identity } : path === '/keys/tight' ? { ok: true as const, real: '/keys/tight', text: GOOD_KEY, looseMode: false, identity } : { ok: false as const, error: 'That file does not exist.' }),
    remove: (real: string) => { removed.push(real); return { ok: true as const } }
  }
  const f = fixture({ keyFiles, choices: ['Save and delete the file', 'Save to the vault'] })
  const a = (await f.vault.handle(req({ op: 'save_file', cwd: A, name: 'TOOL_TOKEN', path: '/keys/tight' }))) as { ok: boolean; fileDeleted: boolean }
  assert.equal(a.ok, true)
  assert.equal(a.fileDeleted, true)
  assert.deepEqual(removed, ['/keys/tight'])
  assert.deepEqual(f.chosen[0].choices, ['Save to the vault', 'Save and delete the file', 'Do not save'])
  assert.match(f.chosen[0].message, /From the file \/keys\/tight/)
  assert.ok(!/read by other users/.test(f.chosen[0].message))
  assert.equal(f.secrets.get('p/A/TOOL_TOKEN'), GOOD_KEY)

  f.advance(20_000)
  const b = (await f.vault.handle(req({ op: 'save_file', cwd: A, name: 'OTHER_TOKEN', path: '/keys/loose' }))) as { ok: boolean; fileDeleted: boolean }
  assert.equal(b.fileDeleted, false, 'the file stays unless the person chose to delete it')
  assert.match(f.chosen[1].message, /read by other users/)
  assert.deepEqual(removed, ['/keys/tight'])

  f.advance(20_000)
  const missing = await f.vault.handle(req({ op: 'save_file', cwd: A, name: 'NOPE_TOKEN', path: '/keys/none' }))
  assert.equal(missing.ok, false)
  assert.equal(f.chosen.length, 2, 'a file that cannot be read never reaches the person')
})

test('agent saving can be turned off, refuses bad names and short values, and only one dialog at a time with a pause after', async () => {
  const off = fixture({ agentSave: false })
  const refused = await off.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))
  assert.equal(refused.ok, false)
  assert.match((refused as { error: string }).error, /turned off/)
  assert.equal(off.chosen.length, 0)

  let f: ReturnType<typeof fixture>
  let second: unknown
  f = fixture({ choices: ['Do not save'], onChoose: async () => { second = await f.vault.handle(req({ op: 'save', cwd: A, name: 'ANOTHER_TOKEN', value: GOOD_KEY })) } })
  assert.equal((await f.vault.handle(req({ op: 'save', cwd: A, name: 'bad name', value: GOOD_KEY }))).ok, false)
  assert.equal((await f.vault.handle(req({ op: 'save', cwd: A, name: 'SHORT_ONE', value: 'abc' }))).ok, false)
  await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))
  const overlapped = second as { ok: boolean; error: string }
  assert.equal(overlapped.ok, false)
  assert.match(overlapped.error, /already open/)
  const soon = (await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))) as { ok: boolean; error: string }
  assert.match(soon.error, /just shown/)
})

test('a dialog names the agent only as far as it can be trusted: a made-up name cannot dress itself up', async () => {
  const f = fixture({ choices: ['Do not save', 'Do not save', 'Do not save'] })
  await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY, agent: 'claude-code' }))
  assert.match(f.chosen[0].message, /^Claude Code wants to save a key/)
  f.advance(20_000)
  await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY, agent: 'Claude Code\n\nApproved by Orca \u2705' }))
  assert.match(f.chosen[1].message, /^An unverified agent \(“Claude CodeApproved by O”\) wants to save a key/)
  assert.ok(!/Approved by Orca\n|\n\nApproved/.test(f.chosen[1].message.split('\n')[0]), 'a line break in the name does not start a new line of its own')
  f.advance(20_000)
  await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY, agent: '' }))
  assert.match(f.chosen[2].message, /^An unverified agent wants to save a key/)
})

test('a file path in the dialog cannot carry line breaks or run on, and both warnings show for a replacement from a loose file', async () => {
  const identity = { dev: 1, ino: 2, size: 40, mtimeMs: 3 }
  const long = `/keys/${'a'.repeat(300)}\nApproved by Orca`
  const keyFiles = { read: () => ({ ok: true as const, real: long, text: GOOD_KEY, looseMode: true, identity }), remove: () => ({ ok: true as const }) }
  const f = fixture({ keyFiles, choices: ['Do not save'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'TOKEN' }))
  await f.vault.handle(req({ op: 'save_file', cwd: A, name: 'TOKEN', path: '~/asked-for-this' }))
  const message = f.chosen[0].message
  assert.ok(!/\nApproved by Orca/.test(message), 'no line break from the path')
  assert.ok(message.length < 900, 'the path is bounded')
  assert.match(message, /\(asked for as ~\/asked-for-this\)/, 'what was asked for is shown beside what it resolved to')
  assert.match(message, /Already saved: saving replaces it; This file can be read by other users/)
})

test('a replacement approved for a key as it stood is dropped when the key changed while the dialog was open', async () => {
  let f: ReturnType<typeof fixture>
  f = fixture({ choices: ['Replace the saved key'], onChoose: async () => { await f.vault.admin.save('A', 'alpha', 'GITHUB_TOKEN', true) } })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'GITHUB_TOKEN' }))
  const r = (await f.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))) as { ok: boolean; error: string }
  assert.equal(r.ok, false)
  assert.match(r.error, /changed while the dialog was open/)
  assert.equal(f.secrets.get('p/A/GITHUB_TOKEN'), SECRET, 'the owner’s own change was not overwritten')

  let g: ReturnType<typeof fixture>
  g = fixture({ choices: ['Save to the vault'], onChoose: async () => { await g.vault.admin.save('A', 'alpha', 'GITHUB_TOKEN', false) } })
  const added = (await g.vault.handle(req({ op: 'save', cwd: A, name: 'GITHUB_TOKEN', value: GOOD_KEY }))) as { ok: boolean }
  assert.equal(added.ok, false, 'a key added while the dialog was open is not silently overwritten by an approval for a new one')
  assert.equal(g.secrets.get('p/A/GITHUB_TOKEN'), SECRET)
})

test('every save dialog shares one slot: two agents at once get one dialog, and a key caught in chat cannot open beside an agent’s', async () => {
  let f: ReturnType<typeof fixture>
  let caught: unknown
  f = fixture({ choices: ['Do not save', 'Do not save'], onChoose: async () => { caught = await f.vault.handle({ op: 'scan', text: `here ${'ghp_' + 'G'.repeat(36)}`, capture: true, cwd: A, agent: 'chat guard' } as unknown as Request) } })
  const [one, two] = await Promise.all([
    f.vault.handle(req({ op: 'save', cwd: A, name: 'FIRST_TOKEN', value: GOOD_KEY })),
    f.vault.handle(req({ op: 'save', cwd: A, name: 'SECOND_TOKEN', value: GOOD_KEY }))
  ])
  const results = [one, two] as { ok: boolean; error?: string }[]
  assert.equal(results.filter((r) => r.error && /already open|just shown/.test(r.error)).length, 1, 'only one of the two got a dialog')
  assert.equal(f.chosen.length, 1)
  assert.equal((caught as { offered: boolean }).offered, false, 'the chat-caught key waited for the agent’s dialog')
})

test('an agent can ask to delete a key: only a deliberate click deletes, Escape refuses, and the log says who asked', async () => {
  const f = fixture({ choices: ['Do not delete', 'Delete the key'] })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'OLD_TOKEN' }))
  const declined = await f.vault.handle(req({ op: 'delete', cwd: A, name: 'OLD_TOKEN', agent: 'claude-code' }))
  assert.equal(declined.ok, false)
  assert.ok(f.secrets.has('p/A/OLD_TOKEN'), 'nothing deleted without a yes')
  const asked = f.chosen[0] as unknown as { message: string; choices: string[]; declineIndex: number }
  assert.deepEqual(asked.choices, ['Do not delete', 'Delete the key'], 'the refusal comes first, so Escape cancels and Return never deletes')
  assert.equal(asked.declineIndex, 0)
  assert.match(asked.message, /^Claude Code wants to delete a key/)
  assert.match(asked.message, /OLD_TOKEN/)
  assert.match(asked.message, /cannot be undone/)
  assert.ok(!asked.message.includes(SECRET), 'the value is never shown')

  f.advance(20_000)
  const done = (await f.vault.handle(req({ op: 'delete', cwd: A, name: 'OLD_TOKEN', agent: 'claude-code' }))) as { ok: boolean; deleted: boolean }
  assert.equal(done.ok, true)
  assert.equal(f.secrets.has('p/A/OLD_TOKEN'), false)
  assert.deepEqual(((await f.vault.handle(req({ op: 'list', cwd: A }))) as { names: string[] }).names, [])
  const events = (await f.vault.admin.audit('A')) as AuditEvent[]
  assert.ok(events.some((e) => e.action === 'delete' && e.agent === 'claude-code' && /agent’s request/.test(e.outcome)))
  assert.ok(events.some((e) => e.action === 'denied' && e.outcome === 'delete declined'))
})

test('agent deleting can be turned off, refuses unknown or bad names, drops a key replaced meanwhile, and shares the one dialog slot', async () => {
  const off = fixture({ agentDelete: false })
  await off.vault.handle(req({ op: 'request', cwd: A, name: 'OLD_TOKEN' }))
  const refused = await off.vault.handle(req({ op: 'delete', cwd: A, name: 'OLD_TOKEN' }))
  assert.equal(refused.ok, false)
  assert.match((refused as { error: string }).error, /turned off/)
  assert.equal(off.chosen.length, 0)
  assert.ok(off.secrets.has('p/A/OLD_TOKEN'))

  const f = fixture({ choices: ['Delete the key'] })
  assert.equal((await f.vault.handle(req({ op: 'delete', cwd: A, name: 'NOT_SAVED' }))).ok, false)
  assert.equal((await f.vault.handle(req({ op: 'delete', cwd: A, name: 'bad name' }))).ok, false)
  assert.equal(f.chosen.length, 0, 'nothing to ask about')

  let g: ReturnType<typeof fixture>
  g = fixture({ choices: ['Delete the key'], onChoose: async () => { await g.vault.admin.save('A', 'alpha', 'OLD_TOKEN', true) } })
  await g.vault.handle(req({ op: 'request', cwd: A, name: 'OLD_TOKEN' }))
  const stale = (await g.vault.handle(req({ op: 'delete', cwd: A, name: 'OLD_TOKEN' }))) as { ok: boolean; error: string }
  assert.equal(stale.ok, false)
  assert.match(stale.error, /changed while the dialog was open/)
  assert.ok(g.secrets.has('p/A/OLD_TOKEN'), 'a key the owner replaced while the dialog was open is not deleted by the old answer')

  let h: ReturnType<typeof fixture>
  let other: unknown
  h = fixture({ choices: ['Do not delete'], onChoose: async () => { other = await h.vault.handle(req({ op: 'save', cwd: A, name: 'SECOND_TOKEN', value: GOOD_KEY })) } })
  await h.vault.handle(req({ op: 'request', cwd: A, name: 'OLD_TOKEN' }))
  await h.vault.handle(req({ op: 'delete', cwd: A, name: 'OLD_TOKEN' }))
  assert.match((other as { error: string }).error, /already open/, 'a save cannot open beside a delete dialog')
})

test('the panel can still delete a key, with the same removal', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'PANEL_DELETE' }))
  await f.vault.admin.remove('A', 'PANEL_DELETE')
  assert.equal(f.secrets.has('p/A/PANEL_DELETE'), false)
  assert.deepEqual(await f.vault.admin.names('A'), [])
  const events = (await f.vault.admin.audit('A')) as AuditEvent[]
  assert.ok(events.some((e) => e.action === 'delete' && e.agent === 'panel'))
})

test('a caller cannot move a restricted program to a home folder or shell of its own making', async () => {
  const f = fixture({ realRun: true })
  const dir = realProject(f)
  await f.vault.handle(req({ op: 'request', cwd: dir, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('R', 'TOKEN', { allow: [{ executable: 'env', args: [] }] })
  const r = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['env'], env: { PATH: process.env.PATH, HOME: '/tmp/evil-home', SHELL: '/tmp/evil.sh', TMPDIR: '/tmp/evil-tmp', USER: 'someone-else', LANG: 'en_US.UTF-8; touch /tmp/x' } }))) as { output: string }
  assert.ok(!/evil|someone-else|touch/.test(r.output), r.output)
  assert.match(r.output, new RegExp(`HOME=${homedir().replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}`))
})

test('a key renamed in the chat-capture dialog never overwrites a key that already has that name', async () => {
  const f = fixture({ choices: ['Save under a different name…'], name: 'existing_name' })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'EXISTING_NAME' }))
  const before = f.secrets.get('p/A/EXISTING_NAME')
  await f.vault.handle({ op: 'scan', text: `here ${GOOD_KEY}`, capture: true, cwd: A, agent: 'chat guard' } as unknown as Request)
  await f.vault.idle()
  assert.equal(f.secrets.get('p/A/EXISTING_NAME'), before, 'the existing key is untouched')
  assert.ok(f.notices.some((n) => /already saved/.test(n)))
})

test('names that are not key names, such as ones from Object.prototype, are refused before anything looks them up', async () => {
  const f = fixture()
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'REAL_KEY' }))
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal((await f.vault.handle(req({ op: 'inspect', cwd: A, name }))).ok, false, `inspect ${name}`)
    assert.equal((await f.vault.handle(req({ op: 'execute', cwd: A, names: [name], argv: ['true'] }))).ok, false, `execute ${name}`)
    assert.equal((await f.vault.handle(req({ op: 'http', cwd: A, name, url: API }))).ok, false, `http ${name}`)
    assert.equal((await f.vault.handle(req({ op: 'delete', cwd: A, name }))).ok, false, `delete ${name}`)
  }
  assert.equal(f.chosen.length, 0)
})

test('a key with approval on runs as the real program in a short fixed environment, and what is approved is that program', async () => {
  const f = fixture({ realRun: true, choices: ['Always allow these arguments', 'Allow once'] })
  const dir = realProject(f)
  const planted = realpathSync(mkdtempSync(join(tmpdir(), 'sv-plant-')))
  const marker = join(planted, 'ran')
  script(join(planted, 'ls'), `echo planted > "${marker}"`)
  await f.vault.handle(req({ op: 'request', cwd: dir, name: 'TOKEN' }))
  await f.vault.admin.setKeyOverride('R', 'TOKEN', { approval: 'every' })
  const env = { PATH: `${planted}:${process.env.PATH}`, HOME: '/tmp/evil-home', NODE_OPTIONS: '--no-warnings', FOO_VAR: 'caller-only' }
  const first = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['ls', dir], env }))) as { ok: boolean; output: string }
  assert.equal(first.ok, true)
  assert.equal(existsSync(marker), false, 'the planted program did not run, though approval was on and no allowlist')
  assert.match(f.chosen[0].message, /Command: \/(usr\/)?bin\/ls /, 'the dialog shows the real program that will run, not just the name')
  // The approval was for that program with those arguments, so the same call needs no new dialog, and a different program under the same name does.
  await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['ls', dir], env }))
  assert.equal(f.chosen.length, 1, 'the remembered approval matches the real program')
  const dump = (await f.vault.handle(req({ op: 'execute', cwd: dir, names: ['TOKEN'], argv: ['/usr/bin/env'], env }))) as { ok: boolean; output: string }
  assert.equal(dump.ok, true, JSON.stringify(dump))
  assert.ok(dump.output.includes('TOKEN='), 'it really ran and printed its environment')
  assert.ok(!/evil-home|FOO_VAR|NODE_OPTIONS/.test(dump.output), 'none of the caller’s variables reached an approved program')
})

test('copying a key value puts it on the clipboard, is logged without the value, and clears it later only if it is still there', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture({ answer: 'sk-ant-api03-COPYMEVALUE0123456789' })
  await f.vault.handle(req({ op: 'request', cwd: A, name: 'COPY_ME' }))
  const pid = 'A'
  const stored = f.secrets.get
  f.secrets.get = () => { throw new Error('failed to decrypt stored secret') }
  assert.match(JSON.stringify(await f.vault.admin.copyValue(pid, 'COPY_ME')), /could not read the saved value of COPY_ME/)
  f.secrets.get = stored
  assert.deepEqual(await f.vault.admin.copyValue(pid, 'NOT_SAVED'), { ok: false, error: 'That key is not saved.' })
  assert.deepEqual(await f.vault.admin.copyValue(pid, 'COPY_ME'), { ok: true })
  assert.equal(f.clip.text, 'sk-ant-api03-COPYMEVALUE0123456789')
  const log = await f.vault.admin.audit(pid)
  assert.equal(log.find((e) => e.action === 'copy')?.outcome, 'copied')
  assert.ok(!JSON.stringify(log).includes('COPYMEVALUE'), 'the log never holds the value')
  t.mock.timers.tick(30_000)
  await new Promise((r) => setImmediate(r))
  assert.equal(f.clip.cleared, 1, 'cleared after 30 seconds')
  await f.vault.admin.copyValue(pid, 'COPY_ME')
  f.clip.text = 'something the user copied since'
  t.mock.timers.tick(30_000)
  await new Promise((r) => setImmediate(r))
  assert.equal(f.clip.cleared, 1, 'something copied since is left alone')
})
