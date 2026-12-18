import { AGENTS, AGENT_INFO, isAgent } from './agents'
import { matchScore } from './search'
import {
  atom, Badge, Box, Button, Callout, Card, Code, Collapsible, EmptyState, Heading, IconButton, Input, RelativeTime, Row, Select, Separator, Stack, Switch, Tab, Tabs, Text, Textarea,
  files, plugin, read, set, settings, type PanelContext
} from 'orca'
import { formatRules, parseRules, type Approval } from './rules'
import type { ProjectView, KeyView } from './vault'
import type { AgentStatus } from './protocol'
import './protocol'

const views = atom<ProjectView[] | null>(null)
const selected = atom('vault-project', '', { persist: 'plugin' })
const tab = atom('vault-tab', 'keys', { persist: 'plugin' })
const agents = atom<AgentStatus[] | null>(null)
const audit = atom<Awaited<ReturnType<typeof loadAudit>>>([])
const busy = atom(false)
const error = atom<string | null>(null)
const notice = atom<string | null>(null)
const drafts = atom<Record<string, string>>({})
const globals = atom<Record<string, unknown>>({})
const guards = atom<Record<string, boolean>>({})
const setupState = atom<{ installed: Record<string, boolean>; desired: Record<string, { tool: boolean; guard: boolean }> } | null>(null)
const confirming = atom('')
const openKeySettings = atom('')
const showDefaults = atom(false)

const loadAudit = (projectId: string) => plugin.request('vault.audit', { projectId })

/** A panel request is cut off after 30 s by default; typing a name and a key into native dialogs can take longer. 120 s is the most Orca allows. */
const DIALOG_WAIT = { timeoutMs: 120_000 }

const ERROR_MS = 8000
const NOTICE_MS = 4000
const tokens = { error: 0, notice: 0 }

/** Shows a message that clears itself, unless a newer one has replaced it. */
function flash(kind: 'error' | 'notice', text: string): void {
  const token = ++tokens[kind]
  set(kind === 'error' ? error : notice, text)
  setTimeout(() => {
    if (tokens[kind] === token) set(kind === 'error' ? error : notice, null)
  }, kind === 'error' ? ERROR_MS : NOTICE_MS)
}

function clearMessages(): void {
  tokens.error++
  tokens.notice++
  set(error, null)
  set(notice, null)
}

async function perform(work: () => Promise<void>, done?: string): Promise<void> {
  set(busy, true)
  clearMessages()
  try {
    await work()
    if (done) flash('notice', done)
  } catch (e) {
    if (!(e instanceof Declined)) flash('error', e instanceof Error ? e.message : 'Something went wrong.')
  } finally {
    set(busy, false)
  }
}

/** The person closed the popup. That is a choice, not a failure, so nothing is shown. */
class Declined extends Error {}

function checkSaved(r: { ok: boolean; error?: string; declined?: boolean }): void {
  if (r.ok) return
  throw r.declined ? new Declined() : new Error(r.error ?? 'Not saved.')
}

async function refresh(): Promise<void> {
  const next = await plugin.request('vault.overview')
  set(views, next)
  if (!next.some((p) => p.id === read(selected))) set(selected, next[0]?.id ?? '')
  const id = read(selected)
  if (id) set(audit, await loadAudit(id))
}

async function refreshAgents(): Promise<void> {
  set(agents, await plugin.request('setup.status'))
  set(setupState, await plugin.request('setup.state'))
}

/** Runs a load without holding the panel busy. A failure is shown, and the rest of the panel carries on. */
function background(load: () => Promise<void>): void {
  load().catch((error) => flash('error', error instanceof Error ? error.message : 'Something could not be loaded.'))
}

export function setup(ctx: PanelContext): void {
  // A key saved from a chat message: show the project that received it, so it does not look as if nothing happened.
  ctx.subscriptions.push(plugin.on('vault.saved', ({ projectId }) => { set(selected, projectId); void perform(refresh) }))
  ctx.subscriptions.push(plugin.on('vault.focus', ({ projectId }) => { if (read(views)?.some((p) => p.id === projectId)) { set(selected, projectId); void perform(refresh) } }))
  void perform(async () => {
    const current = await plugin.request('vault.current').catch(() => ({ projectId: null }))
    if (current.projectId) set(selected, current.projectId)
    await refresh()
  })
  // The agent check can take seconds. Nothing on the Keys tab needs it, so it loads on its own and never holds the buttons disabled.
  background(refreshAgents)
  background(refreshGlobals)
  ctx.subscriptions.push({ dispose: () => {} })
}

const APPROVAL_LABEL: Record<Approval, string> = { off: 'Off', every: 'Every use', session: 'Once per session', hour: 'For 1 hour' }
const APPROVAL_OPTIONS = (Object.keys(APPROVAL_LABEL) as Approval[]).map((value) => ({ value, label: APPROVAL_LABEL[value] }))
const TONE = { ok: 'success', expiring: 'warning', rotate: 'warning', expired: 'danger' } as const
const STATUS_TEXT = { ok: 'Healthy', expiring: 'Expiring soon', rotate: 'Rotation due', expired: 'Expired' } as const

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const parseDay = (text: string): number | null | undefined => {
  if (!text.trim()) return null
  const t = Date.parse(`${text.trim()}T23:59:59Z`)
  return Number.isNaN(t) ? undefined : t
}

const mask = (k: KeyView) => (k.hint ? `••••••${k.hint}` : '••••••••••••')

function FormatMark({ k }: { k: KeyView }) {
  const f = k.format
  // Orca colours text, not an icon, so a recognized key is a bright green check mark, as small as the “i” beside an unrecognized one. Text
  // cannot carry hover text, so what the mark means is on the copy icon next to it (see `markTooltip`).
  if (f.state === 'valid' && !f.admin) return <IconButton icon="check" size="xs" variant="ghost" tone="success" label={f.tooltip} tooltip={f.tooltip} />
  if (f.state === 'valid' || f.state === 'suspect') return <IconButton icon="warning" size="xs" variant="ghost" label={f.tooltip} tooltip={f.tooltip} />
  return <IconButton icon="info" size="xs" variant="ghost" label={f.tooltip} tooltip={f.tooltip} />
}

/** The copy icon's hover text: the name, what the mark beside it means (when it is a check or a warning), and what a click does. */
const copyTooltip = (k: KeyView, what: 'name' | 'value') =>
  [k.name, ...(k.format.state === 'unknown' ? [] : [k.format.tooltip]), what === 'value' ? 'Click to copy the key (cleared from the clipboard after 30 seconds)' : 'Click to copy the name'].join('\n')


/** Orca gives a panel no clipboard, so the plugin's worker copies for it. What it copies follows the "Copy button copies" setting. */
const copyWhat = (): 'name' | 'value' => (read(globals).copyButton === 'value' ? 'value' : 'name')

async function copyKey(projectId: string, name: string): Promise<void> {
  try {
    const r = await plugin.request('vault.copy', { projectId, name })
    if (!r.ok) throw new Error(r.error)
    flash('notice', r.what === 'value' ? `Copied the key ${name}. The clipboard is cleared in 30 seconds.` : `Copied ${name}.`)
  } catch (error) {
    flash('error', `Nothing was copied: ${error instanceof Error ? error.message : 'unknown error'}`)
  }
}

function KeyDetail({ project, k }: { project: ProjectView; k: KeyView }) {
  const pid = project.id
  const id = `${pid}/${k.name}`
  const arming = read(confirming) === id
  const settingsOpen = read(openKeySettings) === id
  const rules = formatRules(k.override.allow ?? undefined)
  const arm = () => {
    set(confirming, id)
    setTimeout(() => { if (read(confirming) === id) set(confirming, '') }, 4000)
  }
  return (
    <Stack gap="xs">
      <Box direction="row" align="center" gap="xs" width="100%">
        <Box direction="row" align="center" gap="xs" grow shrink minWidth={0}>
          <Box shrink minWidth={0}><Text size="xs" weight="semibold" truncate>{k.name}</Text></Box>
          <Box shrink={false}><FormatMark k={k} /></Box>
        </Box>
        <Box shrink={false}><Text size="xs" muted>{mask(k)}</Text></Box>
        <Box shrink={false}><IconButton icon="copy" size="xs" variant="ghost" label={`Copy ${k.name}`} tooltip={copyTooltip(k, copyWhat())} onPress={() => copyKey(pid, k.name)} /></Box>
        <Box shrink={false}><IconButton icon="edit" size="xs" variant="ghost" label={`Replace ${k.name}`} tooltip={`Replace ${k.name}`} disabled={read(busy) || !project.known}
            onPress={() => perform(async () => {
              const r = await plugin.request('vault.save', { projectId: pid, projectName: project.name, name: k.name, replace: true }, DIALOG_WAIT)
              checkSaved(r)
              await refresh()
            }, `${k.name} replaced.`)} /></Box>
        <Box shrink={false}><IconButton variant={arming ? 'solid' : 'ghost'} tone="danger" size="xs" icon={arming ? 'check' : 'delete'} disabled={read(busy)}
            label={arming ? `Confirm delete ${k.name}` : `Delete ${k.name}`} tooltip={arming ? `Click again to delete ${k.name}` : `Delete ${k.name}`}
            onPress={() => {
              if (!arming) return arm()
              set(confirming, '')
              return perform(async () => { await plugin.request('vault.remove', { projectId: pid, name: k.name }); await refresh() }, `${k.name} deleted.`)
            }} /></Box>
        <Box shrink={false}><IconButton icon="more" size="xs" variant={settingsOpen ? 'outline' : 'ghost'} label={`Settings for ${k.name}`} tooltip={`Settings for ${k.name}`} onPress={() => set(openKeySettings, settingsOpen ? '' : id)} /></Box>
      </Box>
      {!settingsOpen && <Text muted size="xs" truncate>{`${k.status === 'ok' ? 'Healthy' : STATUS_TEXT[k.status]} · ${k.policy.approval === 'off' ? 'No approval' : 'Approval'} · ${k.policy.allow === null ? 'Any command' : 'Allowlist'} · ${k.length} characters`}</Text>}
      {settingsOpen && <Stack gap="sm">
        <Row gap="xs" align="center" wrap>
          {k.status !== 'ok' && <Badge tone={TONE[k.status]}>{STATUS_TEXT[k.status]}</Badge>}
          {k.policy.approval !== 'off' && <Badge tone="accent">Approval</Badge>}
          {k.policy.allow !== null && <Badge tone="accent">Allowlist</Badge>}
        </Row>
        <Text muted size="xs">{`${k.length} characters · Changed ${day(k.changedAt)}${k.lastUsedAt ? ` · last used ${day(k.lastUsedAt)}` : ' · never used'}`}</Text>
        <Select label="Approve on use" value={k.override.approval ?? 'inherit'} options={[{ value: 'inherit', label: `Inherit (${APPROVAL_LABEL[project.policy.approval ?? project.global.approval]})` }, ...APPROVAL_OPTIONS]}
          onChange={(value) => perform(async () => {
            const { approval: _drop, ...rest } = k.override
            await plugin.request('vault.setKeyOverride', { projectId: pid, name: k.name, override: value === 'inherit' ? rest : { ...rest, approval: value as Approval } })
            await refresh()
          })} />
        <Input label="Expires (YYYY-MM-DD, blank for never)" defaultValue={k.expiresAt === undefined ? '' : day(k.expiresAt)} placeholder="2027-01-31"
          onSubmit={(text) => {
            const at = parseDay(text)
            if (at === undefined) return flash('error', 'Use the form YYYY-MM-DD.')
            return perform(async () => { await plugin.request('vault.setExpiry', { projectId: pid, name: k.name, expiresAt: at }); await refresh() })
          }} />
        <Row gap="sm" align="center" wrap>
          <Text muted size="xs">{k.hosts.length ? `Web requests may reach: ${k.hosts.join(', ')}` : 'No sites approved for web requests yet (the first request asks you).'}</Text>
          {k.hosts.length > 0 && <Button variant="outline" size="sm" disabled={read(busy)} onPress={() => perform(async () => { await plugin.request('vault.setKeyHosts', { projectId: pid, name: k.name, hosts: [] }); await refresh() }, 'Approved sites cleared.')}>Forget sites</Button>}
        </Row>
        <Textarea label="Command allowlist (one rule per line; empty means any command)" rows={3} defaultValue={rules}
          placeholder={'curl -s https://api.openai.com/*\nnpm test ...'}
          onChange={(text) => set(drafts, { ...read(drafts), [id]: text })} />
        <Row><Button variant="outline" size="sm" disabled={read(busy)} onPress={() => perform(async () => {
          const text = read(drafts)[id] ?? rules
          await plugin.request('vault.setKeyOverride', { projectId: pid, name: k.name, override: { ...k.override, allow: parseRules(text) } })
          await refresh()
        }, 'Allowlist saved.')}>Save allowlist</Button></Row>
      </Stack>}
    </Stack>
  )
}

const INHERIT = 'inherit'

/** A project's own value, or nothing so it follows the global default from Orca's Settings. */
function Defaults({ project }: { project: ProjectView }) {
  const g = project.global
  const save = (next: ProjectView['policy']) => perform(async () => { await plugin.request('vault.setProjectPolicy', { projectId: project.id, policy: next }); await refresh() })
  const without = <K extends keyof ProjectView['policy']>(key: K) => { const { [key]: _drop, ...rest } = project.policy; return rest }
  return (
    <Card title="Project defaults" description="New keys in this project follow these. A single key can override them. Anything left on “global default” follows Orca Settings, under Plugins, Secret Vault.">
      <Stack gap="sm">
        <Select label="Activity log" value={project.policy.audit === undefined ? INHERIT : project.policy.audit ? 'on' : 'off'}
          options={[{ value: INHERIT, label: `Global default (${g.audit ? 'On' : 'Off'})` }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]}
          onChange={(value) => save(value === INHERIT ? without('audit') : { ...project.policy, audit: value === 'on' })} />
        <Select label="Default approval for new keys" value={project.policy.approval ?? INHERIT}
          options={[{ value: INHERIT, label: `Global default (${APPROVAL_LABEL[g.approval]})` }, ...APPROVAL_OPTIONS]}
          onChange={(value) => save(value === INHERIT ? without('approval') : { ...project.policy, approval: value as Approval })} />
        <Input label="Remind to rotate after (days)" defaultValue={project.policy.rotateEveryDays === undefined ? '' : String(project.policy.rotateEveryDays)} placeholder={`${g.rotateEveryDays} (global default)`} maxLength={4}
          onSubmit={(text) => {
            if (!text.trim()) return save(without('rotateEveryDays'))
            const n = Number(text)
            if (!Number.isInteger(n) || n < 0) return flash('error', 'Use a whole number of days, 0 to turn it off, or leave it blank for the global default.')
            return save({ ...project.policy, rotateEveryDays: n })
          }} />
      </Stack>
    </Card>
  )
}

const query = atom('vault-query', '')
const score = (k: KeyView, q: string) => matchScore(q, k.name, k.format.label)

function Keys() {
  const all = read(views)
  if (!all) return <Text muted>Loading…</Text>
  if (all.length === 0) return <EmptyState title="No keys yet">Ask an agent to set one up, or add one here after opening a project.</EmptyState>
  const project = all.find((p) => p.id === read(selected)) ?? all[0]
  const q = read(query).trim().toLowerCase()
  // Best matches first; with nothing typed, the usual order.
  const shown = q ? project.keys.map((k) => ({ k, s: score(k, q) })).filter((m) => m.s > 0).sort((a, b) => b.s - a.s || a.k.name.localeCompare(b.k.name)).map((m) => m.k) : project.keys
  const elsewhere = q ? all.filter((p) => p.id !== project.id).map((p) => ({ name: p.name, n: p.keys.filter((k) => score(k, q) > 0).length })).filter((p) => p.n > 0) : []
  return (
    <Stack gap="sm">
      <Input label="Search keys" labelHidden type="search" placeholder="Search keys" value={read(query)} onChange={(value) => set(query, value)} />
      <Row gap="sm" align="center">
        <Select label="Project" labelHidden value={project.id} options={all.map((p) => ({ value: p.id, label: p.known ? p.name : `${p.name} (not in Orca)` }))}
          onChange={(value) => { set(selected, value); void perform(refresh) }} />
        <IconButton icon="settings" label="Project defaults" tooltip="Project defaults" variant={read(showDefaults) ? 'outline' : 'ghost'} onPress={() => set(showDefaults, !read(showDefaults))} />
        {project.known && <IconButton icon="add" label="Add a key" tooltip="Add a key" variant="ghost" disabled={read(busy)} onPress={() => addKey(project)} />}
        {project.known && <IconButton icon="file-text" label="Paste keys" tooltip={'Paste keys from the clipboard\nNAME value, NAME=value or a .env block'} variant="ghost" disabled={read(busy)} onPress={() => pasteKeys(project)} />}
      </Row>
      {read(showDefaults) && <Defaults project={project} />}
      {!project.known && (
        <Callout tone="warning" title="This project is no longer in Orca">
          <Stack gap="sm">
            <Text>Its keys are still saved, so you can move them to a project you choose.</Text>
            <Select label="Move keys to" placeholder="Choose a project" options={all.filter((p) => p.known).map((p) => ({ value: p.id, label: p.name }))}
              onChange={(to) => perform(async () => { const r = await plugin.request('vault.rebind', { from: project.id, to }); await refresh(); flash('notice', `${r.moved} key(s) moved.`) })} />
          </Stack>
        </Callout>
      )}
      {project.keys.length === 0 ? <Text muted>No keys saved for this project.</Text> : shown.length === 0 ? (
        <Stack gap="xs">
          <Text muted>{`No key in ${project.name} matches “${read(query).trim()}”.`}</Text>
          {elsewhere.length > 0 && <Text muted size="xs">{`Also in: ${elsewhere.map((p) => `${p.name} (${p.n})`).join(', ')}. Pick that project above.`}</Text>}
        </Stack>
      ) : (
        <Stack gap="none">
          {shown.map((k, i) => (
            // Every other row is tinted so neighbouring keys read as separate rows, in light and dark themes alike.
            <Box key={k.name} background={i % 2 === 1 ? 'muted' : 'none'} radius="md" paddingX="sm" paddingY="sm">
              <KeyDetail project={project} k={k} />
            </Box>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

/** Two native dialogs in turn, each with the cursor already in its box and Enter as the default: the key's name, then its private value. */
function addKey(project: ProjectView) {
  return perform(async () => {
    const r = await plugin.request('vault.create', { projectId: project.id, projectName: project.name }, DIALOG_WAIT)
    checkSaved(r)
    await refresh()
    if (r.existed) throw new Error('That key is already saved. Use its replace icon to change the value.')
  }, 'Key saved. The popup took the value; it was never shown here.')
}

/** Reads what was copied, shows it masked in a native dialog, and saves after one confirmation. The text never appears in this panel. */
function pasteKeys(project: ProjectView) {
  return perform(async () => {
    const r = await plugin.request('vault.import', { projectId: project.id, projectName: project.name }, DIALOG_WAIT)
    if (!r.ok) {
      if (r.declined) return
      throw new Error(r.error)
    }
    await refresh()
    flash('notice', `Saved ${r.saved.length} key${r.saved.length === 1 ? '' : 's'}: ${r.saved.join(', ')}.${r.skipped.length ? ` Skipped, already saved: ${r.skipped.join(', ')}.` : ''}`)
  })
}

const ACTION_TONE: Record<string, 'neutral' | 'success' | 'warning' | 'danger' | 'accent'> = {
  run: 'neutral', request: 'accent', replace: 'accent', approved: 'success', denied: 'danger', delete: 'warning', inspect: 'neutral', expired: 'warning'
}
/** The log keeps short internal names; the panel says what happened in plain words. */
const ACTION_LABEL: Record<string, string> = { request: 'added', replace: 'replaced', delete: 'deleted', run: 'used', inspect: 'checked', http: 'web request', approved: 'approved', denied: 'denied', expired: 'expired', copy: 'copied' }

const AGENT_NAME: Record<string, string> = Object.fromEntries(AGENTS.map((a) => [a, AGENT_INFO[a].label]))
// The names agents call themselves when they connect, plus the ones in agents.ts.
const AGENT_LABEL: Record<string, string> = { ...AGENT_NAME, 'claude-code': 'Claude Code', 'codex-mcp-client': 'Codex', panel: 'This panel', cli: 'Command line', unknown: 'Unknown agent' }
const agentLabel = (name: string) => AGENT_LABEL[name] ?? name

function Activity() {
  const events = read(audit)
  const id = read(selected)
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Text muted size="xs">Names, actions and outcomes only. A command is never stored: just its program name and a short fingerprint.</Text>
        <Button variant="outline" size="sm" disabled={!events.length} onPress={() => perform(async () => {
          await files.saveAs({ suggestedName: `secret-vault-activity-${id}.json`, mimeType: 'application/json', data: JSON.stringify(events, null, 2) })
        })}>Export</Button>
      </Row>
      {events.length === 0 ? <Text muted>Nothing recorded yet.</Text> : (
        <Stack gap="md">
          {events.slice(0, 200).map((e, i) => (
            <Stack key={`${e.at}-${i}`} gap="none">
              <Row justify="between" align="center" gap="sm">
                <Text weight="semibold" truncate>{e.name}</Text>
                <RelativeTime at={e.at} format="duration" muted />
              </Row>
              <Row gap="xs" align="center">
                <Badge tone={ACTION_TONE[e.action] ?? 'neutral'}>{ACTION_LABEL[e.action] ?? e.action}</Badge>
                <Text muted size="xs" truncate>
                  {[agentLabel(e.agent), e.terminal ? `tab ${e.terminal.slice(-6)}` : null, e.site ? `site ${e.site}` : e.executable ? `ran ${e.executable}` : null, e.outcome].filter(Boolean).join(' · ')}
                </Text>
              </Row>
            </Stack>
          ))}
        </Stack>
      )}
    </Stack>
  )
}


function setAgent(agent: string, enabled: boolean) {
  const before = read(agents)
  // Show the new position at once; undo it if the agent refuses.
  set(agents, (before ?? []).map((a) => (a.agent === agent ? { ...a, state: enabled ? 'registered' : 'missing' } : a)))
  return perform(async () => {
    try {
      const r = await plugin.request('setup.set', { agent, enabled })
      if (!r.ok) throw new Error(`${AGENT_NAME[agent] ?? agent}: ${r.detail || 'could not change it'}`)
      await refreshAgents()
    } catch (e) {
      set(agents, before)
      throw e
    }
  }, `${AGENT_NAME[agent] ?? agent} ${enabled ? 'can now ask for keys privately' : 'no longer has the Secret Vault tool'}. Start a new session in it to see the change.`)
}

async function refreshGlobals(): Promise<void> {
  set(globals, await settings.get())
  set(guards, await plugin.request('guard.status'))
}

/** The plugin's own settings, the same values Orca's Settings page shows. */
function setGlobal(key: string, value: string | number | boolean, then?: string) {
  return perform(async () => {
    await settings.set(key, value)
    await refreshGlobals()
    await refresh()
  }, then)
}

function Hint({ children }: { children: string }) {
  return <Text muted size="xs">{children}</Text>
}

const COPY_OPTIONS = [{ value: 'name', label: 'The key name' }, { value: 'value', label: 'The key itself' }]

function GlobalDefaults() {
  const g = read(globals)
  const approval = typeof g.defaultApproval === 'string' ? g.defaultApproval : 'off'
  return (
    <Card title="Defaults for every project" description="A project, or a single key, can override each of these.">
      <Stack gap="md">
        <Stack gap="none">
          <Switch label="Record an activity log" checked={g.defaultAudit !== false} onChange={(checked) => setGlobal('defaultAudit', checked)} />
          <Hint>Records who used which key and when, without the command or the value.</Hint>
        </Stack>
        <Separator />
        <Stack gap="xs">
          <Select label="Approve on use" value={approval} options={APPROVAL_OPTIONS} onChange={(value) => setGlobal('defaultApproval', value)} />
          <Hint>Ask you before an agent uses a key.</Hint>
        </Stack>
        <Stack gap="xs">
          <Input label="Remind to rotate after (days)" defaultValue={String(typeof g.defaultRotateDays === 'number' ? g.defaultRotateDays : 90)} maxLength={4}
            onSubmit={(text) => {
              const n = Number(text)
              if (!Number.isInteger(n) || n < 0 || n > 3650) return flash('error', 'Use a whole number of days from 0 to 3650.')
              return setGlobal('defaultRotateDays', n)
            }} />
          <Hint>0 turns the reminder off. Press Enter to save.</Hint>
        </Stack>
        <Separator />
        <Stack gap="none">
          <Switch label="Offer to save a key caught in chat" checked={g.guardSaveToVault !== false} onChange={(checked) => setGlobal('guardSaveToVault', checked)} />
          <Hint>When “Stop keys typed into chat” holds a message back, a dialog offers to save its key to the vault. Nothing is saved until you confirm.</Hint>
        </Stack>
        <Separator />
        <Stack gap="xs">
          <Select label="Copy button copies" value={g.copyButton === 'value' ? 'value' : 'name'} options={COPY_OPTIONS} onChange={(value) => setGlobal('copyButton', value)} />
          <Hint>The key's name, or the key itself. A copied key is cleared from the clipboard after 30 seconds. It is not hidden from other apps while it is there, and a clipboard manager may keep it.</Hint>
        </Stack>
        <Separator />
        <Stack gap="none">
          <Switch label="Hide encoded copies of keys" checked={g.hardenedMasking !== false} onChange={(checked) => setGlobal('hardenedMasking', checked)} />
          <Hint>Also masks base64, hex and reversed copies in command output.</Hint>
        </Stack>
      </Stack>
    </Card>
  )
}

/** Everything for every installed agent: the Secret Vault tool and the key check. */
function setUpAll() {
  return perform(async () => {
    const r = await plugin.request('setup.all', undefined, DIALOG_WAIT)
    await refreshAgents()
    await refreshGlobals()
    if (r.problems.length) throw new Error(r.problems.join(' '))
    flash('notice', `Set up for ${r.agents.map((a) => AGENT_NAME[a] ?? a).join(', ')}. Start a new session in each agent to use it.`)
  })
}

function setGuardFor(agent: string, enabled: boolean) {
  const before = read(guards)
  set(guards, { ...before, [agent]: enabled })
  return perform(async () => {
    try {
      const r = await plugin.request('guard.set', { agent, enabled })
      if (!r.ok) throw new Error(r.error ?? 'Could not change it.')
      await refreshGlobals()
    } catch (e) {
      set(guards, before)
      throw e
    }
  }, `${AGENT_NAME[agent] ?? agent}: keys typed into chat ${enabled ? 'will be held back' : 'are no longer checked'}. Start a new session to see the change.`)
}

const TOOL_TEXT: Record<string, string> = { notinstalled: 'Not installed on this computer', unknown: 'Could not check' }

/** One agent: its name and a switch for the tool, a one-line state, and the key check tucked behind “Options”. */
function AgentRow({ a, shade }: { a: AgentStatus; shade: boolean }) {
  const info = isAgent(a.agent) ? AGENT_INFO[a.agent] : undefined
  const usable = a.state !== 'notinstalled' && a.state !== 'unknown'
  const checking = read(guards)[a.agent] === true
  const line = TOOL_TEXT[a.state] ?? `${a.state === 'registered' ? 'Tool on' : 'Tool off'}${info?.guard === false ? ' · no key check available' : ` · key check ${checking ? 'on' : 'off'}`}`
  return (
    <Box background={shade ? 'muted' : 'none'} radius="md" paddingX="sm" paddingY="sm">
      <Stack gap="none">
        <Switch label={AGENT_NAME[a.agent] ?? a.agent} checked={a.state === 'registered'} disabled={read(busy) || !usable} onChange={(checked) => setAgent(a.agent, checked)} />
        <Hint>{line}</Hint>
        {usable && (
          <Collapsible title="Options">
            <Stack gap="xs">
              {info?.guard === false
                ? <Hint>{`${info.label} has no hook that can stop a message before it is sent, so a key typed into its chat cannot be held back. The tool still keeps keys out of it.`}</Hint>
                : <>
                    <Switch label="Stop keys typed into chat" checked={checking} disabled={read(busy)} onChange={(checked) => setGuardFor(a.agent, checked)} />
                    <Hint>{a.agent === 'codex' ? 'Marked trusted in Codex for you, since Codex ignores a hook it has not trusted.' : a.agent === 'grok' ? 'Grok also reads Claude Code’s key check, so it stays on while Claude Code’s is on. A recognized key is held back before it is sent, and a dialog offers to save it.' : 'A recognized key is held back before it is sent, and a dialog offers to save it.'}</Hint>
                  </>}
              {info && !info.tested && <Hint>Untested: built from its documentation and still to be checked on a real install.</Hint>}
            </Stack>
          </Collapsible>
        )}
      </Stack>
    </Box>
  )
}

function Setup() {
  const list = read(agents)
  const all = list ?? []
  const installed = all.filter((a) => a.state !== 'notinstalled' && a.state !== 'unknown')
  const connected = installed.filter((a) => a.state === 'registered').length
  const tested = all.filter((a) => isAgent(a.agent) && AGENT_INFO[a.agent].tested)
  const others = all.filter((a) => !(isAgent(a.agent) && AGENT_INFO[a.agent].tested))
  const otherInstalled = others.filter((a) => a.state !== 'notinstalled' && a.state !== 'unknown')
  const otherMissing = others.filter((a) => a.state === 'notinstalled' || a.state === 'unknown')
  const wantsGuard = (a: AgentStatus) => !isAgent(a.agent) || AGENT_INFO[a.agent].guard
  const allSet = installed.length > 0 && installed.every((a) => a.state === 'registered' && (!wantsGuard(a) || read(guards)[a.agent] === true))
  return (
    <Stack gap="md">
      <Card title="Agents" description={list ? `${connected} of ${installed.length} installed agents can ask for keys privately. Changes apply to new sessions.` : 'Checking…'}>
        <Stack gap="sm">
          {list && installed.length > 0 && (
            allSet
              ? <Row gap="xs" align="center"><Badge tone="success">All set</Badge><Text muted size="xs">Every installed agent is ready.</Text></Row>
              : <Row gap="sm" align="center"><Button disabled={read(busy)} onPress={setUpAll}>Set up everything</Button><Hint>Every installed agent. Those marked untested are built from documentation only.</Hint></Row>
          )}
          <Stack gap="none">{tested.map((a, i) => <AgentRow key={a.agent} a={a} shade={i % 2 === 1} />)}</Stack>
          {others.length > 0 && (
            <Collapsible title={`More agents (untested${otherInstalled.length ? `, ${otherInstalled.length} installed` : ''})`}>
              <Stack gap="none">
                {otherInstalled.map((a, i) => <AgentRow key={a.agent} a={a} shade={i % 2 === 1} />)}
                {otherMissing.length > 0 && <Hint>{`Not installed on this computer: ${otherMissing.map((a) => AGENT_NAME[a.agent] ?? a.agent).join(', ')}.`}</Hint>}
              </Stack>
            </Collapsible>
          )}
        </Stack>
      </Card>
      <GlobalDefaults />
    </Stack>
  )
}

function Point({ children }: { children: string }) {
  return <Text size="sm">{children}</Text>
}

/** What the plugin does, what its marks mean, and where it stops. Plain words; no value, key or name appears here. */
function Info() {
  return (
    <Stack gap="sm">
      <Collapsible title="How it works" defaultOpen>
        <Stack gap="xs">
          <Point>An agent asks for a key by name. A native popup takes the value from you and keeps it in Orca's encrypted store, per project.</Point>
          <Point>Agents never see the value. A command that needs it runs inside the plugin, and only masked output goes back.</Point>
          <Point>This panel and the activity log show names and keep values hidden.</Point>
          <Point>An agent that has just made a key can ask to save it: from a file it names (the key never passes through the agent) or, if the key is already in the conversation, directly. Either way you approve in a dialog, and a key that was in the conversation should be rotated.</Point>
        </Stack>
      </Collapsible>
      <Collapsible title="What the marks mean">
        <Stack gap="xs">
          <Point>Green ring with a check: the key's shape matches a known provider format. A shape check only; it has not been tested with the provider.</Point>
          <Point>Amber triangle: an Admin key (manages the organization), or a shape that looks cut off or mistyped. Hover for the detail.</Point>
          <Point>Grey “i”: the format isn't recognized. That is normal for services outside the list.</Point>
          <Point>The masked value shows the last 6 characters, only for keys of 30 or more characters. Shorter keys stay fully hidden.</Point>
        </Stack>
      </Collapsible>
      <Collapsible title="The buttons">
        <Stack gap="xs">
          <Point>Plus: asks for a name, then for the value, in two native dialogs.</Point>
          <Point>Document icon: paste keys. Copy NAME value, NAME=value or a whole .env block, then press it. You confirm what it found, masked, before anything is saved.</Point>
          <Point>Copy icon: copies the key's name, or the key itself if Setup says so.</Point>
          <Point>Pencil replaces a value. Trash deletes, and needs a second press. The three dots open the key's settings.</Point>
        </Stack>
      </Collapsible>
      <Collapsible title="Protections you can turn on">
        <Stack gap="xs">
          <Point>Approve on use: you are asked before an agent uses the key. Once, for the session, for an hour, or always for the same arguments (a file they run can change later).</Point>
          <Point>Command allowlist: one rule per line, for example <Code>curl -s https://api.openai.com/*</Code>. A trailing <Code>...</Code> allows any further arguments. A key with an allowlist only runs as a direct command that matches a rule.</Point>
          <Point>Expiry: a key stops working on its date, with reminders 14, 7 and 1 days before. Rotation reminder: a nudge after the number of days you set.</Point>
          <Point>Each can be set for every project in Setup, for one project with the cog, or for one key.</Point>
        </Stack>
      </Collapsible>
      <Collapsible title="Limits worth knowing">
        <Stack gap="xs">
          <Point>Agents run as you, so a determined process can still read the store. Claude Code is the one agent that can be blocked from reading .env files or the store.</Point>
          <Point>Masking hides a whole key and its encoded copies in what a command prints, and pieces of a key can still show. A command that gets a key can still send it elsewhere. Only an allowlist, approval or the approved sites really limit use, and a new key has none of them on by default.</Point>
          <Point>A request names its project by its folder, which cannot be proven.</Point>
          <Point>“Stop keys typed into chat” holds back a message that contains a recognized key, in Claude Code, Codex and Grok, before it reaches the model, then offers to save the key to the vault (you can turn that offer off). It only knows the key formats in the list, so an unusual key still goes through. For Codex it also marks only its own key check as trusted, through Codex's own settings.</Point>
          <Point>A key you type or paste is still in the chat box until you send it. Use the plus or paste buttons instead.</Point>
          <Point>A clipboard manager may keep a copy of what you pasted. Clearing the clipboard does not reach its history.</Point>
          <Point>macOS only for now.</Point>
        </Stack>
      </Collapsible>
      <Collapsible title="If something looks wrong">
        <Stack gap="xs">
          <Point>“Not running” or “out of date”: start a new session in that agent. Sessions already open keep an older copy of the tool.</Point>
          <Point>No popup showing: it can open behind another window, so look for a dialog under your windows.</Point>
          <Point>Paste asks for permission: allow it, or use the plus button instead.</Point>
          <Point>The plugin log: <Code>orca plugin logs</Code> followed by this plugin's name as <Code>orca plugin list</Code> shows it.</Point>
        </Stack>
      </Collapsible>
    </Stack>
  )
}

function Messages() {
  const e = read(error)
  const n = read(notice)
  const close = (kind: 'error' | 'notice') => { tokens[kind]++; set(kind === 'error' ? error : notice, null) }
  return (
    <Stack gap="sm">
      {e && <Callout tone="danger" title="Could not complete that"><Row justify="between" align="start"><Text>{e}</Text><IconButton icon="close" label="Dismiss" size="sm" variant="ghost" onPress={() => close('error')} /></Row></Callout>}
      {n && <Box background="success" radius="md" paddingX="md" paddingY="sm"><Row justify="between" align="center"><Text>{n}</Text><IconButton icon="close" label="Dismiss" size="sm" variant="ghost" onPress={() => close('notice')} /></Row></Box>}
    </Stack>
  )
}

export default function Panel() {
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Secret Vault</Heading>
        <Button variant="ghost" icon="refresh" disabled={read(busy)} onPress={() => perform(async () => { await refresh(); await refreshAgents(); await refreshGlobals() })}>Refresh</Button>
      </Row>
      <Tabs label="Secret Vault" value={read(tab)} onChange={(value) => set(tab, value)}>
        <Tab value="keys" label="Keys" icon="database"><Keys /></Tab>
        <Tab value="activity" label="Activity" icon="activity"><Activity /></Tab>
        <Tab value="setup" label="Setup" icon="plug"><Setup /></Tab>
        <Tab value="info" label="Info" icon="info"><Info /></Tab>
      </Tabs>
      {/* Below the content, so a message never pushes the list down as it appears or disappears. */}
      <Messages />
    </Stack>
  )
}
