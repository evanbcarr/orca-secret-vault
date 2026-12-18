import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'

// Loading a module compiles it. A syntax slip in the worker (an `await` in a function that is not async, say) stops the whole plugin
// from starting, and nothing else in the tests imports it. Importing runs no setup: the worker only does anything when Orca calls
// its default function.
test('the worker and every module it uses load without a syntax error', async () => {
  for (const name of ['./worker', './autosetup', './vault', './serve', './prompt', './rich-dialog', './prompt-guard', './register', './envparse', './formats', './model', './guard', './clipboard', './exec', './open', './instructions']) {
    const mod = await import(name)
    assert.ok(mod, name)
  }
  const worker = await import('./worker')
  assert.equal(typeof worker.default, 'function', 'the worker exports its activate function')
})

test('the worker only acts for real inside Orca’s own plugin host, never under a check or a test', async () => {
  const { inRealHost } = await import('./worker')
  assert.equal(inRealHost(['/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper', '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js']), true)
  assert.equal(inRealHost(['/Users/x/.nvm/versions/node/v22/bin/node', '/some/test-runner.mjs']), false)
  assert.equal(inRealHost(['node']), false)
  assert.equal(inRealHost([]), false)
})
