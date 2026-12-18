import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'orca/testing'
import { trustOurCodexHook } from './codex-trust'

const fake = fileURLToPath(new URL('../test-support/fake-codex-app-server.mjs', import.meta.url))
const run = (mode: string, extra: Record<string, unknown> = {}) => {
  process.env.FAKE_MODE = mode
  return trustOurCodexHook({ command: ['node', fake], cwd: '/tmp', timeoutMs: 5000, ...extra })
}

test('only our own hook is trusted, and the others are left exactly as they were', async () => {
  const out = join(mkdtempSync(join(tmpdir(), 'sv-trust-')), 'writes.json')
  process.env.FAKE_OUT = out
  const r = await run('normal')
  delete process.env.FAKE_OUT
  assert.deepEqual(r, { ok: true, trusted: 1, already: 0 })
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [['/h/hooks.json:user_prompt_submit:1:0']], 'exactly one entry was written: ours. Not Orca’s, and not the other untrusted hook')
})

test('an already trusted hook is not written again', async () => {
  assert.deepEqual(await run('already'), { ok: true, trusted: 0, already: 1 })
})

test('a Codex that will not record trust is reported, never assumed', async () => {
  const r = await run('refuses')
  assert.equal(r.ok, false)
  assert.match((r as { error: string }).error, /still untrusted/)
})

test('a Codex that is missing, silent or closed gives an explanation, not a hang', async () => {
  const missing = await trustOurCodexHook({ command: ['/no/such/codex', 'app-server'], cwd: '/tmp', timeoutMs: 3000 })
  assert.equal(missing.ok, false)
  const silent = await run('silent', { timeoutMs: 600 })
  assert.deepEqual(silent, { ok: false, error: 'Codex did not answer in time' })
  const closed = await trustOurCodexHook({ command: ['node', '-e', 'process.exit(0)'], cwd: '/tmp', timeoutMs: 3000 })
  assert.equal(closed.ok, false)
})

test('with the exact hook command given, a hook that only mentions our name is not trusted', async () => {
  const out = join(mkdtempSync(join(tmpdir(), 'sv-trust-')), 'writes.json')
  process.env.FAKE_OUT = out
  const r = await run('normal', { hookCommand: 'node "/x/.orca-secret/bin/orca-secret-guard"' })
  const none = await run('normal', { hookCommand: 'node "/elsewhere/orca-secret-guard"' })
  delete process.env.FAKE_OUT
  assert.deepEqual(r, { ok: true, trusted: 1, already: 0 })
  assert.equal(none.ok, false, 'a command line that Codex does not list as ours is a failure, never a quiet success')
  assert.match((none as { error: string }).error, /did not list/)
})
