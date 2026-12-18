import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'orca/testing'
import { scanText } from './formats'
import { DEFAULT_POLICY } from './model'
import { GUARD_MARK, guardEnabled, setGuard } from './prompt-guard'
import { createService } from './serve'
import { createVault, listen } from './vault'

const A = (n: number) => 'A'.repeat(n)
// Synthetic keys built from documented shapes. Never real.
const ANTHROPIC = `sk-ant-api03-${A(93)}AA`
const GITHUB = `ghp_${A(36)}`

test('scanning finds recognized keys inside ordinary text and says what kind, never the key', () => {
  const r = scanText(`please use ${ANTHROPIC} for this, and my token is "${GITHUB}".`)
  assert.deepEqual(r.map((f) => f.id).sort(), ['anthropic-api', 'github-pat'])
  assert.ok(!JSON.stringify(r).includes('AAAAAAAA'))
  assert.equal(scanText(`ANTHROPIC_API_KEY=${ANTHROPIC}`)[0].id, 'anthropic-api', 'a key after = is found')
  assert.equal(scanText(`key: ${ANTHROPIC}`)[0].id, 'anthropic-api', 'a key after : is found')
  assert.equal(scanText(`(${ANTHROPIC}),`)[0].id, 'anthropic-api', 'punctuation around it does not hide it')
})

test('ordinary messages are left alone', () => {
  for (const text of [
    'Can you fix the failing test in src/panel.tsx and run it again?',
    'the quick brown fox jumps over the lazy dog 1234567890',
    'See https://example.com/docs/some/long/path/that/goes/on-and-on-and-on for details',
    'sk-learn is a library, and so is sk-image-tools-and-more',
    'git commit -m "update README and bump version to 1.2.3"',
    ''
  ]) assert.deepEqual(scanText(text), [], text)
})

test('a string that only starts like a key is not reported, and a short word that starts alike is not either', () => {
  assert.deepEqual(scanText(`here: ${ANTHROPIC.slice(0, 60)}`), [], 'cut off, so not a valid key')
  assert.deepEqual(scanText(`sk-ant-api03-${A(120)}`), [], 'the wrong length is not a valid key')
  assert.deepEqual(scanText('ghp_ is the prefix GitHub uses'), [])
  assert.deepEqual(scanText('AIzaSomethingLongButWordsOnly'), [])
})

const guardBin = fileURLToPath(new URL('../bin/orca-secret-guard', import.meta.url))

function runGuard(stdin: string, socket: string) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn('node', [guardBin], { env: { ...process.env, ORCA_SECRET_SOCKET: socket } })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => resolve({ code, out, err }))
    child.stdin.end(stdin)
  })
}

test('the hook script blocks a message with a key, shows why without the key, and lets everything else through', async () => {
  const odd = `sk-ant-api03-${A(120)}`
  const vault = createVault({
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    store: { get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => [] },
    workspaces: async () => [],
    hardenedMasking: async () => true,
    defaults: async () => ({ ...DEFAULT_POLICY }),
    ask: async () => null,
    askName: async () => null,
    choose: async () => null,
    run: async () => ({ code: 0, output: '' }),
    clipboard: { read: async () => '', write: async () => {}, clear: async () => {} },
    saveCaught: async () => false,
    notify: async () => {},
    now: () => Date.now()
  })
  const socket = join(mkdtempSync(join(tmpdir(), 'sv-guard-')), 'sock')
  const server = await listen(socket, (r) => vault.handle(r), () => {})
  try {
    const blocked = await runGuard(JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: `use this key ${ANTHROPIC} please` }), socket)
    assert.equal(blocked.code, 2, 'exit 2 is what blocks the message')
    assert.match(blocked.err, /Not sent/)
    assert.match(blocked.err, /Anthropic API key/)
    assert.match(blocked.err, /Add it with Secret Vault instead/, 'with saving off it points at the panel')
    assert.match(blocked.err, /No save dialog: offering to save is turned off in Setup|No save dialog: .* is not inside an Orca project|No save dialog: the message did not say which folder/, 'it says why no dialog opened')
    assert.ok(!blocked.err.includes('AAAAAAAA') && !blocked.out.includes('AAAAAAAA'), 'the key is never repeated')

    const fine = await runGuard(JSON.stringify({ prompt: 'please run the tests and tell me what fails' }), socket)
    assert.equal(fine.code, 0)
    assert.equal(fine.err, '')

    assert.equal((await runGuard(JSON.stringify({ prompt: `look at this ${odd}` }), socket)).code, 0, 'a string that only starts like a key is left alone')
    assert.equal((await runGuard('not json at all', socket)).code, 0, 'a garbled hook input fails open')
    assert.equal((await runGuard(JSON.stringify({ prompt: '' }), socket)).code, 0)
    assert.equal((await runGuard(JSON.stringify({ user_prompt: `x ${GITHUB}` }), socket)).code, 2, 'the other field names are read too')
    const filler = 'lorem ipsum dolor sit amet '.repeat(15_000)
    assert.ok(filler.length > 262_144)
    assert.equal((await runGuard(JSON.stringify({ prompt: `${filler} ${GITHUB}` }), socket)).code, 2, 'a key at the end of a message over the vault limit is still held back')
    const straddling = `${'a'.repeat(199_989)} ${GITHUB}${' b'.repeat(80_000)}`
    assert.equal(straddling.indexOf(GITHUB), 199_990, 'the key starts ten characters before the first piece ends')
    assert.equal((await runGuard(JSON.stringify({ prompt: straddling }), socket)).code, 2, 'a key cut by the first piece is found whole in the overlap')
    assert.equal((await runGuard(JSON.stringify({ prompt: filler }), socket)).code, 0, 'a long message with no key is let through')
  } finally {
    server.close()
  }
  const gone = join(tmpdir(), 'no-such-socket-guard')
  const down = await runGuard(JSON.stringify({ prompt: `key ${ANTHROPIC}` }), gone)
  assert.equal(down.code, 2, 'with the vault not running, an unmistakable key is still held back')
  assert.match(down.err, /could not check it/)
  assert.ok(!down.err.includes('AAAAAAAA'))
  assert.equal((await runGuard(JSON.stringify({ prompt: `token glpat-${'a'.repeat(20)} here` }), gone)).code, 2, 'with the vault down, every format in the table is still held back, not only the best-known ones')
  assert.equal((await runGuard(JSON.stringify({ prompt: 'please run the tests and summarise the result' }), gone)).code, 0, 'an ordinary message is never stuck')
  assert.equal((await runGuard('not json', gone)).code, 0)
  assert.equal((await runGuard(JSON.stringify({ prompt: `odd ${odd}` }), gone)).code, 0, 'with the vault down, a string that only starts like a key is still left alone')
})

const BIN = '/Users/test/.orca-secret/bin'

test('installing for Claude Code adds one marked entry beside the existing hooks, keeps everything else, and backs the file up once', () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-home-'))
  mkdirSync(join(home, '.claude'))
  const original = { model: 'opus', hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'orca-status-hook' }] }], Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } }
  const path = join(home, '.claude', 'settings.json')
  writeFileSync(path, `${JSON.stringify(original, null, 2)}\n`)

  assert.equal(guardEnabled(home, 'claude'), false)
  assert.deepEqual(setGuard(home, 'claude', true, BIN), { ok: true })
  assert.deepEqual(setGuard(home, 'claude', true, BIN), { ok: true }, 'installing twice adds nothing')
  const after = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(after.model, 'opus')
  assert.deepEqual(after.hooks.Stop, original.hooks.Stop)
  assert.equal(after.hooks.UserPromptSubmit.length, 2)
  assert.equal(after.hooks.UserPromptSubmit[0].hooks[0].command, 'orca-status-hook', 'the existing hook is untouched and first')
  assert.ok(after.hooks.UserPromptSubmit[1].hooks[0].command.includes(GUARD_MARK))
  assert.equal(guardEnabled(home, 'claude'), true)
  assert.deepEqual(JSON.parse(readFileSync(`${path}.secret-vault.bak`, 'utf8')), original, 'the backup is the file as it was')

  assert.deepEqual(setGuard(home, 'claude', false, BIN), { ok: true })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), original, 'removing restores exactly what was there')
  assert.equal(guardEnabled(home, 'claude'), false)
})

test('installing for Grok is its own small file, and removing deletes it', () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-home-'))
  const path = join(home, '.grok', 'hooks', 'secret-vault.json')
  assert.deepEqual(setGuard(home, 'grok', true, BIN), { ok: true })
  const file = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(file.hooks.UserPromptSubmit[0].hooks[0].timeout, 10)
  assert.ok(file.hooks.UserPromptSubmit[0].hooks[0].command.includes(GUARD_MARK))
  assert.equal(guardEnabled(home, 'grok'), true)
  assert.deepEqual(setGuard(home, 'grok', false, BIN), { ok: true })
  assert.equal(existsSync(path), false)
})

test('a settings file that is not valid JSON is left exactly as it was', () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-home-'))
  mkdirSync(join(home, '.claude'))
  const path = join(home, '.claude', 'settings.json')
  writeFileSync(path, '{ "model": "opus", ')
  const r = setGuard(home, 'claude', true, BIN)
  assert.equal(r.ok, false)
  assert.equal(readFileSync(path, 'utf8'), '{ "model": "opus", ')
  assert.equal(existsSync(`${path}.secret-vault.bak`), false)
})

test('removing from Claude when it was the only hook removes the empty event too', () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-home-'))
  setGuard(home, 'claude', true, BIN)
  setGuard(home, 'claude', false, BIN)
  const after = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))
  assert.equal(after.hooks.UserPromptSubmit, undefined)
})

test('with saving on, the hook still blocks at once and says a dialog is asking', async () => {
  const saved: string[] = []
  const vault = createVault({
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    store: { get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => [] },
    workspaces: async () => [{ projectId: 'P', project: 'proj', path: '/work/proj' }],
    hardenedMasking: async () => true,
    defaults: async () => ({ ...DEFAULT_POLICY }),
    ask: async () => null,
    askName: async () => null,
    // The person is slow to answer. The hook must not wait for them.
    choose: () => new Promise((resolve) => setTimeout(() => (saved.push('answered'), resolve('Do not save')), 400)),
    run: async () => ({ code: 0, output: '' }),
    clipboard: { read: async () => '', write: async () => {}, clear: async () => {} },
    saveCaught: async () => true,
    notify: async () => {},
    now: () => Date.now()
  })
  const socket = join(mkdtempSync(join(tmpdir(), 'sv-guard2-')), 'sock')
  const server = await listen(socket, (r) => vault.handle(r), () => {})
  try {
    const started = Date.now()
    const r = await runGuard(JSON.stringify({ cwd: '/work/proj', prompt: `use ${ANTHROPIC}` }), socket)
    assert.equal(r.code, 2)
    assert.match(r.err, /A dialog is asking whether to save it/)
    assert.ok(Date.now() - started < 380, 'the hook returned before the person answered')
    assert.deepEqual(saved, [], 'the dialog was still open when the hook finished')
    await vault.idle()
    assert.deepEqual(saved, ['answered'])
  } finally {
    server.close()
  }
})

test('the socket is created again when something removes it, and an old worker never deletes a newer one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sv-serve-'))
  const path = join(dir, 'sock')
  const handle = async () => ({ ok: true as const, who: 'x' })
  const quiet = () => {}
  const ask = (p: string) => new Promise<boolean>((resolve) => { const c = connect(p); c.on('connect', () => (c.destroy(), resolve(true))); c.on('error', () => resolve(false)) })

  const a = createService(path, handle, quiet)
  await a.start()
  assert.equal(await ask(path), true)
  assert.equal(await a.repair(), false, 'nothing to repair while the socket is there')
  rmSync(path)
  assert.equal(await ask(path), false)
  assert.equal(await a.repair(), true, 'repaired after the file was removed')
  assert.equal(await ask(path), true)

  // A reload: the new worker takes the path, then the old worker shuts down.
  const b = createService(path, handle, quiet)
  await b.start()
  await a.stop()
  assert.equal(await ask(path), true, 'the old worker closing did not delete the new worker’s socket')
  await b.stop()
  assert.equal(existsSync(path), false, 'a worker removes its own socket on a clean stop')
})

test('with the vault down, the real guard script holds back keys in formats outside its built-in list', async () => {
  const gone = join(tmpdir(), 'no-such-socket-guard-2')
  for (const key of [`glpat-${'a'.repeat(20)}`, `hf_${'a'.repeat(34)}`, `npm_${'a'.repeat(36)}`, `pplx-${'A'.repeat(48)}`, `dop_v1_${'0123456789abcdef'.repeat(4)}`, `SG.${'A'.repeat(22)}.${'A'.repeat(43)}`]) {
    assert.equal((await runGuard(JSON.stringify({ prompt: `use ${key} please` }), gone)).code, 2, key.slice(0, 10))
  }
})
