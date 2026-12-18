import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { DAY, type KeyOverride } from './model'
import type { ProjectView } from './vault'

const now = Date.UTC(2026, 10, 21)
const policy = { audit: true, approval: 'off' as const, allow: null, rotateEveryDays: 90 }
const key = (name: string, extra: Partial<ProjectView['keys'][number]> = {}) => ({
  name, createdAt: now - 10 * DAY, changedAt: now - DAY, length: 51, hint: 'abc123', format: { state: 'valid' as const, label: 'Anthropic API key', admin: false, tooltip: 'Appears valid: Anthropic API key\nShape check only; not tested with Anthropic.' }, override: {}, policy, status: 'ok' as const, hosts: [] as string[], ...extra
})

function setup(overview: ProjectView[]) {
  const calls: { name: string; input: unknown }[] = []
  const record = <T,>(name: string, result: T) => (input: unknown) => (calls.push({ name, input }), result)
  const host = mockHost({
    requests: {
      'vault.overview': () => overview,
      'vault.audit': () => [{ at: now, name: 'OPENAI_API_KEY', action: 'run', agent: 'claude-code', terminal: 'term_123456', outcome: 'exit 0', executable: 'curl', hash: 'abc' }],
      'vault.copy': record('vault.copy', { ok: true, what: 'name' }),
      'setup.status': () => [{ agent: 'claude', state: 'registered' }, { agent: 'codex', state: 'missing' }, { agent: 'grok', state: 'notinstalled' }],
      'guard.status': () => ({ claude: true, codex: false, grok: false }),
      'setup.state': () => ({ installed: { claude: true, codex: true, grok: false }, desired: {} }),
      'setup.all': record('setup.all', { agents: ['claude', 'codex'], problems: [] }),
      'guard.set': record('guard.set', { ok: true }),
      'setup.set': record('setup.set', { agent: 'codex', ok: true, detail: '' }),
      'vault.remove': record('vault.remove', { ok: true }),
      'vault.setKeyOverride': record('vault.setKeyOverride', { ok: true }),
      'vault.setExpiry': record('vault.setExpiry', { ok: true }),
      'vault.setProjectPolicy': record('vault.setProjectPolicy', { ok: true }),
      'vault.save': record('vault.save', { ok: true, existed: false }),
      'vault.create': record('vault.create', { ok: true, existed: false }),
      'vault.import': record('vault.import', { ok: true, saved: ['OPENAI_API_KEY', 'STRIPE_KEY'], skipped: ['OLD'], ignored: 0 }),
      'vault.rebind': record('vault.rebind', { moved: 2 })
    }
  })
  return { host, calls }
}

const project = (extra: Partial<ProjectView> = {}): ProjectView => ({ id: 'P', name: 'Demo project', known: true, policy: {}, global: policy, keys: [key('OPENAI_API_KEY'), key('OLD_KEY', { status: 'expired', expiresAt: now - DAY })], ...extra })

test('every key is one row with its own icons, and there is no table', async () => {
  const { host } = setup([project()])
  const view = await mount(panel, { host })
  assert.equal(view.find({ type: 'Table' }), null, 'the duplicate key table is gone')
  assert.ok(view.find({ label: 'Replace OPENAI_API_KEY' }) && view.find({ label: 'Replace OLD_KEY' }), 'both keys have their own row')
  assert.ok(view.find({ text: '••••••abc123' }))
  assert.equal(view.find({ text: 'Project defaults' }), null, 'defaults stay behind the cog')
  assert.equal(view.find({ type: 'Input', label: /value|secret/i }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('rows alternate between no background and a tint so neighbours read as separate', async () => {
  // No agents here, so the Setup tab adds no tinted rows of its own to the page.
  const host = mockHost({ requests: { 'vault.overview': () => [project({ keys: [key('A_ONE'), key('B_TWO'), key('C_THREE')] })], 'vault.audit': () => [], 'setup.status': () => [] } })
  const view = await mount(panel, { host })
  const tree = JSON.stringify(view.tree())
  assert.equal(tree.split('"background":"muted"').length - 1, 1, 'only the second row is tinted')
  assert.ok(tree.includes('"background":"none"'))
  await view.unmount()
})

test('the plus button at the top starts the native name and value dialogs', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Add a key' }), 'the plus button is there')
  assert.equal(view.find({ label: 'Key name' }), null, 'no inline box: it could not take the cursor, the native dialog can')
  await view.press({ label: 'Add a key' })
  assert.deepEqual(calls.find((c) => c.name === 'vault.create')?.input, { projectId: 'P', projectName: 'Demo project' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('cancelling the name dialog is silent, and an existing key explains itself', async () => {
  const cancelled = mockHost({ requests: { 'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [], 'vault.create': () => ({ ok: false, error: 'Cancelled.', declined: true }) } })
  const a = await mount(panel, { host: cancelled })
  await a.press({ label: 'Add a key' })
  assert.equal(a.find({ label: 'Could not complete that' }), null)
  await a.unmount()
  const existing = mockHost({ requests: { 'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [], 'vault.create': () => ({ ok: true, existed: true }) } })
  const b = await mount(panel, { host: existing })
  await b.press({ label: 'Add a key' })
  assert.ok(b.find({ text: /already saved/ }))
  await b.unmount()
})

test('a key without a suffix shows dots only', async () => {
  const { hint: _none, ...noHint } = key('SHORT', { length: 12 }) // the mock host rejects `undefined` fields, as Orca does
  const { host } = setup([project({ keys: [noHint] })])
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '••••••••••••' }))
  await view.unmount()
})

test('delete needs a second press; approval and defaults are reachable', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  await view.press({ label: 'Delete OPENAI_API_KEY' })
  assert.equal(calls.length, 0, 'the first press only arms it')
  await view.press({ label: 'Confirm delete OPENAI_API_KEY' })
  assert.deepEqual(calls[0], { name: 'vault.remove', input: { projectId: 'P', name: 'OPENAI_API_KEY' } })
  await view.press({ label: 'Settings for OPENAI_API_KEY' })
  await view.select({ label: 'Approve on use' }, 'every')
  const override = calls.find((c) => c.name === 'vault.setKeyOverride')?.input as { override: KeyOverride }
  assert.equal(override.override.approval, 'every')
  await view.press({ label: 'Project defaults' })
  assert.ok(view.find({ label: 'Default approval for new keys' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('copying a name asks the worker to copy it, and says so when that fails', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  await view.press({ label: 'Copy OPENAI_API_KEY' })
  assert.deepEqual(calls.find((c) => c.name === 'vault.copy')?.input, { projectId: 'P', name: 'OPENAI_API_KEY' })
  assert.ok(view.find({ text: /Copied OPENAI_API_KEY/ }), 'a success is reported')
  assert.deepEqual(view.errors, [])
  await view.unmount()

  const failing = mockHost({ requests: { 'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [], 'vault.current': () => ({ projectId: null }), 'vault.copy': () => ({ ok: false, error: 'The clipboard could not be written (pbcopy exited with 1).' }) } })
  const again = await mount(panel, { host: failing })
  await again.press({ label: 'Copy OPENAI_API_KEY' })
  assert.ok(again.find({ text: /Nothing was copied: The clipboard could not be written/ }), 'a failure says why')
  await again.unmount()
})

test('an orphaned project offers to move its keys, never to delete them', async () => {
  const { host, calls } = setup([project({ known: false }), project({ id: 'Q', name: 'Other', keys: [] })])
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'This project is no longer in Orca' }))
  assert.equal((view.find({ text: 'Replace OPENAI_API_KEY' }) ?? view.find({ label: 'Replace OPENAI_API_KEY' }))?.disabled, true)
  await view.select({ label: 'Move keys to' }, 'Q')
  assert.deepEqual(calls.find((c) => c.name === 'vault.rebind')?.input, { from: 'P', to: 'Q' })
  await view.unmount()
})

test('each agent is its own switch, installed or not', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  await view.select({ label: 'Secret Vault' }, 'setup')
  assert.equal(view.valueOf({ label: 'Claude Code' }), true)
  assert.equal(view.valueOf({ label: 'Codex' }), false)
  assert.equal(view.find({ label: 'Grok' })?.disabled, true)
  assert.ok(view.find({ text: 'Not installed on this computer' }))
  assert.ok(view.find({ label: 'Agents' }) && view.find({ text: /1 of 2 installed agents/ }), 'the card says how many agents are connected')
  assert.equal(view.find({ text: 'Connect agents' }), null, 'no all-in-one buttons')
  await view.toggle({ label: 'Codex' })
  assert.deepEqual(calls.find((c) => c.name === 'setup.set')?.input, { agent: 'codex', enabled: true })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('activity names the agent, the tab and what happened', async () => {
  const { host } = setup([project()])
  const view = await mount(panel, { host })
  await view.select({ label: 'Secret Vault' }, 'activity')
  assert.ok(view.find({ text: 'OPENAI_API_KEY' }))
  assert.ok(view.find({ text: /Claude Code · tab 123456 · ran curl · exit 0/ }))
  assert.ok(view.find({ text: 'used' }), 'a run reads as "used", not the internal word "run"')
  assert.equal(view.find({ text: 'run' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a recognized key shows a small check that carries its own hover text, an admin key an amber mark, and the copy icon repeats it', async () => {
  const admin = { state: 'valid' as const, label: 'Anthropic Admin key', admin: true, tooltip: 'Appears valid: Anthropic Admin key\nManages the organization; cannot call the Messages API.\nShape check only; not tested with Anthropic.' }
  const { host } = setup([project({ keys: [key('GOOD'), key('ADMIN', { format: admin })] })])
  const view = await mount(panel, { host })
  const check = view.find({ label: /Appears valid: Anthropic API key/ })
  assert.equal(check?.props?.icon, 'check')
  assert.match(String(check?.props?.tooltip), /^Appears valid: Anthropic API key\nShape check only/)
  const warn = view.find({ label: /Anthropic Admin key/ })
  assert.equal(warn?.props?.icon, 'warning', 'the admin mark is a warning icon')
  assert.match(String(warn?.props?.tooltip), /Manages the organization/, 'with its own hover text')
  const goodTip = String(view.find({ label: 'Copy GOOD' })?.props?.tooltip)
  assert.match(goodTip, /^GOOD\nAppears valid: Anthropic API key\nShape check only; not tested with Anthropic\.\nClick to copy the name$/)
  assert.match(String(view.find({ label: 'Copy ADMIN' })?.props?.tooltip), /Manages the organization; cannot call the Messages API/)
  assert.ok(goodTip.split('\n').every((line) => line.length <= 62), 'every hover line is short')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('an unrecognized key keeps its grey “i” and its plain copy hover text', async () => {
  const unknown = { state: 'unknown' as const, admin: false, tooltip: 'Format not recognized.\nNormal for services outside the list.' }
  const { host } = setup([project({ keys: [key('ODD', { format: unknown })] })])
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: /Format not recognized/ }), 'the “i” keeps its own hover text')
  assert.equal(String(view.find({ label: 'Copy ODD' })?.props?.tooltip), 'ODD\nClick to copy the name')
  assert.equal(view.find({ label: /Appears valid/ }), null)
  await view.unmount()
})

test('closing the popup shows nothing; a real failure shows a banner that can be dismissed', async () => {
  const declined = mockHost({ requests: {
    'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [],
    'vault.save': () => ({ ok: false, error: 'The person declined to provide OPENAI_API_KEY.', declined: true })
  } })
  const a = await mount(panel, { host: declined })
  await a.press({ label: 'Replace OPENAI_API_KEY' })
  assert.equal(a.find({ label: 'Could not complete that' }), null)
  assert.deepEqual(a.errors, [])
  await a.unmount()

  const failing = mockHost({ requests: {
    'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [],
    'vault.save': () => ({ ok: false, error: 'Name must look like OPENAI_API_KEY.' })
  } })
  const b = await mount(panel, { host: failing })
  await b.press({ label: 'Replace OPENAI_API_KEY' })
  assert.ok(b.find({ label: 'Could not complete that' }))
  await b.press({ label: 'Dismiss' })
  assert.equal(b.find({ label: 'Could not complete that' }), null)
  await b.unmount()
})

test('project defaults can follow the global default, or set their own', async () => {
  const { host, calls } = setup([project({ policy: { approval: 'every' }, global: { ...policy, approval: 'hour' } })])
  const view = await mount(panel, { host })
  await view.press({ label: 'Project defaults' })
  assert.equal(view.valueOf({ label: 'Default approval for new keys' }), 'every')
  assert.equal(view.valueOf({ label: 'Activity log' }), 'inherit')
  await view.select({ label: 'Activity log' }, 'off')
  assert.deepEqual(calls.find((c) => c.name === 'vault.setProjectPolicy')?.input, { projectId: 'P', policy: { approval: 'every', audit: false } })
  await view.select({ label: 'Default approval for new keys' }, 'inherit')
  assert.deepEqual(calls.filter((c) => c.name === 'vault.setProjectPolicy').at(-1)?.input, { projectId: 'P', policy: {} })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the setup tab holds the global defaults and writes the plugin settings', async () => {
  const host = mockHost({
    settings: { defaultAudit: true, defaultApproval: 'off', defaultRotateDays: 90, hardenedMasking: true, guardSaveToVault: true },
    requests: { 'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [] }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Secret Vault' }, 'setup')
  assert.ok(view.find({ label: 'Defaults for every project' }))
  assert.equal(view.valueOf({ label: 'Approve on use' }), 'off')
  await view.select({ label: 'Approve on use' }, 'every')
  await view.toggle({ label: 'Hide encoded copies of keys' })
  assert.equal(view.valueOf({ label: 'Offer to save a key caught in chat' }), true, 'on by default')
  await view.toggle({ label: 'Offer to save a key caught in chat' })
  assert.equal(host.data().settings.guardSaveToVault, false, 'it can be turned off')
  await view.type({ label: /Remind to rotate/ }, '30', { replace: true, submit: true })
  const saved = host.data().settings
  assert.equal(saved.defaultApproval, 'every')
  assert.equal(saved.hardenedMasking, false)
  assert.equal(saved.defaultRotateDays, 30)
  assert.equal(view.valueOf({ label: 'Copy button copies' }), 'name', 'copies the name unless told otherwise')
  await view.select({ label: 'Copy button copies' }, 'value')
  assert.equal(host.data().settings.copyButton, 'value')
  await view.type({ label: /Remind to rotate/ }, 'abc', { replace: true, submit: true })
  assert.ok(view.find({ label: 'Could not complete that' }), 'a bad number is refused')
  assert.deepEqual(host.data().settings.defaultRotateDays, 30)
  await view.unmount()
})

test('the paste button imports from the clipboard and reports names only', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Paste keys' }))
  await view.press({ label: 'Paste keys' })
  assert.deepEqual(calls.find((c) => c.name === 'vault.import')?.input, { projectId: 'P', projectName: 'Demo project' })
  assert.ok(view.find({ text: /Saved 2 keys: OPENAI_API_KEY, STRIPE_KEY\. Skipped, already saved: OLD\./ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()

  const cancelled = mockHost({ requests: { 'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [], 'vault.import': () => ({ ok: false, error: 'Cancelled.', declined: true }) } })
  const b = await mount(panel, { host: cancelled })
  await b.press({ label: 'Paste keys' })
  assert.equal(b.find({ label: 'Could not complete that' }), null, 'cancelling is silent')
  await b.unmount()
})

test('messages appear below the tabs, not above them', async () => {
  const failing = mockHost({ requests: { 'vault.overview': () => [project()], 'vault.audit': () => [], 'setup.status': () => [], 'vault.save': () => ({ ok: false, error: 'Nope.' }) } })
  const view = await mount(panel, { host: failing })
  await view.press({ label: 'Replace OPENAI_API_KEY' })
  const json = JSON.stringify(view.tree())
  assert.ok(json.indexOf('Could not complete that') > json.indexOf('"type":"Tabs"'), 'the banner comes after the tabs')
  await view.unmount()
})

test('the info tab explains the marks and the limits', async () => {
  const { host } = setup([project()])
  const view = await mount(panel, { host })
  await view.select({ label: 'Secret Vault' }, 'info')
  assert.ok(view.find({ label: 'How it works' }) && view.find({ label: 'What the marks mean' }) && view.find({ label: 'Limits worth knowing' }))
  assert.ok(view.find({ text: /Agents never see the value/ }), 'the first section is open')
  const text = JSON.stringify(view.tree())
  assert.ok(text.includes('30 or more characters'), 'the suffix rule is stated')
  assert.ok(text.includes('can still read the store'), 'the main limit is stated plainly')
  assert.ok(text.includes('only knows the key formats in the list'), 'the guard states what it does not cover')
  assert.ok(text.includes('Claude Code, Codex and Grok'), 'all three agents are named')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('each installed agent can hold back keys typed into chat', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  await view.select({ label: 'Secret Vault' }, 'setup')
  assert.equal(view.find({ label: 'Stop keys typed into chat' }), null, 'the key check sits behind Options until opened')
  await view.toggle({ label: 'Options' }) // the first one: Claude Code
  assert.equal(view.valueOf({ label: 'Stop keys typed into chat' }), true, 'Claude Code is on')
  await view.toggle({ label: 'Stop keys typed into chat' })
  assert.deepEqual(calls.find((c) => c.name === 'guard.set')?.input, { agent: 'claude', enabled: false })
  assert.equal(view.findAll({ label: 'Options' }).length, 2, 'Claude Code and Codex, which are installed, each have Options; Grok is not installed')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a key saved from chat makes the panel show the project that received it', async () => {
  const other = project({ id: 'Q', name: 'Elsewhere', keys: [key('FROM_CHAT')] })
  const { host } = setup([project(), other])
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Replace OPENAI_API_KEY' }), 'it starts on the first project')
  assert.equal(view.find({ label: 'Replace FROM_CHAT' }), null)
  await view.post('vault.saved', { projectId: 'Q', name: 'FROM_CHAT' })
  assert.ok(view.find({ label: 'Replace FROM_CHAT' }), 'the panel jumped to the project that got the key')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('one button sets up everything, and once it is all set the button gives way to a badge', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  await view.select({ label: 'Secret Vault' }, 'setup')
  assert.ok(view.find({ text: 'Set up everything' }), 'not all set yet: Codex has no tool and Claude has the tool but the check is off for Codex')
  await view.press({ text: 'Set up everything' })
  assert.ok(calls.some((c) => c.name === 'setup.all'))
  assert.ok(view.find({ text: /Set up for Claude Code, Codex/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()

  const done = mockHost({ requests: {
    'vault.overview': () => [project()], 'vault.audit': () => [],
    'setup.status': () => [{ agent: 'claude', state: 'registered' }, { agent: 'codex', state: 'registered' }, { agent: 'grok', state: 'notinstalled' }],
    'guard.status': () => ({ claude: true, codex: true, grok: false }),
    'setup.state': () => ({ installed: { claude: true, codex: true, grok: false }, desired: {} })
  } })
  const b = await mount(panel, { host: done })
  await b.select({ label: 'Secret Vault' }, 'setup')
  assert.ok(b.find({ text: 'All set' }))
  assert.equal(b.find({ text: 'Set up everything' }), null)
  await b.unmount()
})

test('the search box filters keys by name or format, and says where else a match is', async () => {
  const other = project({ id: 'Q', name: 'Elsewhere', keys: [key('STRIPE_SECRET')] })
  const { host } = setup([project({ keys: [key('OPENAI_API_KEY'), key('GITHUB_TOKEN'), key('DB_PASSWORD')] }), other])
  const view = await mount(panel, { host })
  assert.equal(view.findAll({ label: /^Replace / }).length, 3)
  await view.type({ label: 'Search keys' }, 'git', { replace: true })
  assert.deepEqual(view.findAll({ label: /^Replace / }).map((n) => n.props?.label), ['Replace GITHUB_TOKEN'])
  await view.type({ label: 'Search keys' }, 'anthropic', { replace: true })
  assert.equal(view.findAll({ label: /^Replace / }).length, 3, 'the format name matches too (the fixture keys are Anthropic keys)')
  await view.type({ label: 'Search keys' }, 'stripe', { replace: true })
  assert.equal(view.findAll({ label: /^Replace / }).length, 0)
  assert.ok(view.find({ text: /Also in: Elsewhere \(1\)/ }), 'a match in another project is pointed out')
  await view.type({ label: 'Search keys' }, '', { replace: true })
  assert.equal(view.findAll({ label: /^Replace / }).length, 3)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('typing an allowlist and pressing Save sends exactly those rules', async () => {
  const { host, calls } = setup([project()])
  const view = await mount(panel, { host })
  await view.press({ label: 'Settings for OPENAI_API_KEY' })
  await view.type({ label: /Command allowlist/ }, 'ls ...\nenv', { replace: true })
  await view.press({ text: 'Save allowlist' })
  const sent = calls.filter((c) => c.name === 'vault.setKeyOverride').at(-1)?.input as { name: string; override: KeyOverride }
  assert.ok(sent, 'a request was sent')
  assert.deepEqual(sent.override.allow, [{ executable: 'ls', args: ['...'] }, { executable: 'env', args: [] }])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
