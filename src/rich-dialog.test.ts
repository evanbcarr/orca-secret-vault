import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { richChoose, RICH_SCRIPT, type RichSpec } from './rich-dialog'

const base: RichSpec = {
  heading: 'A key was submitted',
  body: 'For example typed into chat.',
  items: [{ name: 'ANTHROPIC_API_KEY', detail: '••••••zZUiAA   Anthropic API key', note: 'Already saved: saving replaces it' }],
  footer: 'Save it to Orca Customization?',
  buttons: ['Replace the saved key', 'Save under a different name…', 'Do not save'],
  decline: 2,
  dry: true
}

// `dry` builds the whole alert and its details, then stops before showing it, so this checks the macOS calls without a window.
const darwin = process.platform === 'darwin'

test('the macOS alert builds with one, several, or no notes', async () => {
  if (!darwin) return
  assert.equal(await richChoose(base, 20_000), -1)
  assert.equal(await richChoose({ ...base, items: [{ name: 'A_KEY', detail: '••••••abc123   GitHub token' }, { name: 'B_KEY', detail: '••••••def456   Stripe key', note: 'Already saved' }, { name: 'C_KEY', detail: '••••••••' }], buttons: ['Save all to the vault', 'Do not save'], decline: 1 }, 20_000), -1)
  assert.equal(await richChoose({ ...base, body: undefined, footer: undefined, items: [] }, 20_000), -1, 'even with no details')
})

test('text is passed as data: quotes, newlines, backslashes and script-like text cannot break or inject anything', async () => {
  if (!darwin) return
  const nasty = `a "quoted" 'name'\nnew line \\ backslash \${x} </script> \`tick\` ünïcödé 🔑`
  assert.equal(await richChoose({ ...base, heading: nasty, body: nasty, items: [{ name: nasty, detail: nasty, note: nasty }], footer: nasty, buttons: [nasty, 'b', 'c'] }, 20_000), -1)
})

test('a spec the alert cannot use is rejected, so the caller falls back to the plain list', async () => {
  if (!darwin) return
  await assert.rejects(richChoose({ ...base, items: 'not a list' as never }, 20_000))
})

// A stand-in for `execFile` that ends after `ms` with the given error, so the two kinds of failure can be told apart without a window.
const failing = (ms: number, error: Record<string, unknown>) => ((_cmd: string, _args: string[], _opts: unknown, cb: (e: unknown, o: string, s: string) => void) => {
  setTimeout(() => cb(Object.assign(new Error('osascript failed'), error), '', 'boom'), ms)
  return {} as never
}) as never

test('a dialog that could not be built may be replaced by a plainer one; one that was already on screen never is', async () => {
  const logs: string[] = []
  await assert.rejects(richChoose({ ...base, dry: false }, 5000, { exec: failing(5, { code: 1 }), failedFastMs: 200, log: (m) => logs.push(m) }), /osascript failed/)
  assert.match(logs[0], /ended with an error after \d+ ms.*boom/)
  assert.equal(await richChoose({ ...base, dry: false }, 5000, { exec: failing(260, { code: 1 }), failedFastMs: 200 }), null, 'it failed after the person could see it: no second dialog')
  assert.equal(await richChoose({ ...base, dry: false }, 5000, { exec: failing(5, { signal: 'SIGTERM' }), failedFastMs: 200 }), null, 'closed from outside')
  assert.equal(await richChoose({ ...base, dry: false }, 5000, { exec: failing(5, { killed: true }), failedFastMs: 200 }), null, 'timed out')
})

test('the alert script reads runModal once and never calls its answer', () => {
  assert.ok(!/runModal\(\)/.test(RICH_SCRIPT), 'calling runModal() throws where the bridge has already run it and returned the answer')
  assert.equal((RICH_SCRIPT.match(/alert\.runModal/g) ?? []).length, 1, 'reading it twice would show the dialog twice')
  assert.match(RICH_SCRIPT, /typeof result === 'function'/)
})
