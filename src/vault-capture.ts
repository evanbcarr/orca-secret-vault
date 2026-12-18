import { ENV_NAME, findKeys, type CaughtKey } from './formats'
import { hintOf } from './model'
import { NAME_PATTERN } from './rules'
import { projectFor, type Core } from './vault-core'

/** Offers to save a key that was typed into chat. At most one dialog at a time. */
export function createCapture(core: Core, storeValue: (pid: string, name: string, value: string, agent: string, terminal: string | undefined, outcome?: string, expect?: { rev: string | undefined }) => Promise<void>) {
  const { deps, readMeta } = core

  // At most one save dialog at a time, shared with the ones agents ask for. A key sent again after the dialog closes is offered again: the person
  // may have changed their mind, but only after a pause, so a client that keeps sending key-shaped text cannot keep dialogs opening.
  let capturing: Promise<void> = Promise.resolve()
  const COOLDOWN_MS = 30_000
  const slot = core.dialog

  /** Starts the save dialog and returns at once, so the hook that asked can block the message without waiting for a person. */
  async function offerToSave(text: string, cwd: string | undefined, agent: string | undefined): Promise<{ offered: boolean; reason?: string }> {
    // Claim the one slot before anything asynchronous: two hook calls that arrive together (an agent that runs two of our hook entries,
    // say) must not both get past a check and each open a dialog.
    if (slot.busy) return { offered: false, reason: 'another save dialog is already open' }
    if (deps.now() - slot.closedAt < slot.pause) return { offered: false, reason: 'a save dialog was just shown; try again in a moment' }
    slot.busy = true
    try {
      if (!(await deps.saveCaught())) return release({ offered: false, reason: 'offering to save is turned off in Setup' })
      if (typeof cwd !== 'string' || !cwd.startsWith('/')) return release({ offered: false, reason: 'the message did not say which folder it came from' })
      const project = projectFor(await deps.workspaces(), cwd)
      if (!project) return release({ offered: false, reason: `${cwd} is not inside an Orca project` })
      const keys = findKeys(text).filter((k) => k.state === 'valid')
      if (keys.length === 0) return release({ offered: false, reason: 'no key with a recognized shape could be read from the message' })
      capturing = captureFlow(project, keys, agent ?? 'chat guard')
        .catch((error) => { deps.log?.(`capture: failed: ${error instanceof Error ? error.message : String(error)}`) })
        .finally(() => { slot.busy = false; slot.closedAt = deps.now(); slot.pause = COOLDOWN_MS })
      return { offered: true }
    } catch (error) {
      slot.busy = false
      throw error
    }
  }

  /** Gives the slot back when no dialog is going to open. */
  function release<T>(result: T): T {
    slot.busy = false
    return result
  }

  async function captureFlow(project: { id: string; name: string }, keys: CaughtKey[], agent: string): Promise<void> {
    const log = (m: string) => deps.log?.(`capture: ${m}`)
    const meta = await readMeta(project.id)
    const planned = keys.slice(0, 5).map((k) => ({ ...k, name: k.name ?? ENV_NAME[k.id] ?? 'API_KEY' }))
    const maskOf = (v: string) => { const h = hintOf(v); return h ? `••••••${h}` : '••••••••' }
    const lines = planned.map((k) => `${k.name}   ${maskOf(k.value)}   (${k.label})${meta[k.name] ? '   already saved: would replace it' : ''}`)
    const one = planned.length === 1
    const replacing = one && !!meta[planned[0].name]
    const SAVE = one ? (replacing ? 'Replace the saved key' : 'Save to the vault') : 'Save all to the vault'
    const RENAME = 'Save under a different name…'
    const NO = 'Do not save'
    log(`asking about ${planned.length} key(s) for project ${project.name}: ${planned.map((k) => `${k.name} (${k.label})`).join(', ')}`)
    // The message is already blocked, so there is no hurry: five minutes to answer, not the one minute an approval gets.
    const answer = await deps.choose({
      title: `Secret Vault: ${project.name}`,
      message: `A key-shaped value was submitted to Secret Vault, for example typed into chat. If it came from a chat message, that message was not sent.\n\n${lines.join('\n')}\n\nSave ${one ? 'it' : 'them'} to ${project.name}?`,
      choices: one ? [SAVE, RENAME, NO] : [SAVE, NO],
      timeoutMs: 300_000,
      rich: {
        heading: one ? 'A key was submitted' : `${planned.length} keys were submitted`,
        body: 'For example typed into chat; a chat message with a key is not sent.',
        items: planned.map((k) => ({
          name: k.name,
          detail: `${maskOf(k.value)}   ${k.label}`,
          ...(meta[k.name] ? { note: 'Already saved: saving replaces it' } : {})
        })),
        footer: `Save ${one ? 'it' : 'them'} to ${project.name}?`
      }
    })
    log(`answer: ${answer === null ? 'none (closed or timed out)' : answer}`)
    // Only an exact save choice saves. Anything else (Do not save, the list dialog's Deny, a closed dialog, text we do not recognise) is a no.
    const SAVES = new Set<string>([SAVE, ...(one ? [RENAME] : [])])
    if (!answer || !SAVES.has(answer)) {
      log(`not saving: ${answer === null ? 'no answer' : `the answer was “${answer.slice(0, 40)}”, which is not a save choice`}`)
      return
    }
    if (answer === RENAME && one) {
      const typed = await deps.askName({ title: `Secret Vault: ${project.name}`, message: 'Name for this key, for example OPENAI_API_KEY' })
      log(`name dialog: ${typed === null ? 'cancelled' : 'answered'}`)
      const name = typed?.trim().toUpperCase().replace(/[\s-]+/g, '_')
      if (!name || !NAME_PATTERN.test(name)) {
        log('the name was empty or not a valid variable name, so nothing was saved')
        if (typed !== null) await deps.notify('That name is not a valid variable name (letters, digits and underscores, starting with a letter). Nothing was saved.')
        return
      }
      // The dialog asked about a new key. A name that is already taken is not what was asked, so it is never overwritten from here.
      if (meta[name]) {
        log(`not saving: ${name} is already saved`)
        await deps.notify(`${name} is already saved, so nothing was changed. Replace it from the panel if you mean to.`)
        return
      }
      planned[0] = { ...planned[0], name }
    }
    const saved: string[] = []
    for (const k of planned) {
      if (!NAME_PATTERN.test(k.name)) {
        log(`skipped ${k.name}: not a valid variable name`)
        continue
      }
      try {
        await storeValue(project.id, k.name, k.value, agent, undefined, 'captured', { rev: meta[k.name]?.rev })
      } catch {
        log(`skipped ${k.name}: it changed while the dialog was open`)
        await deps.notify(`${k.name} changed while the dialog was open, so nothing was saved for it.`)
        continue
      }
      saved.push(k.name)
      deps.saved?.(project.id, k.name)
      log(`saved ${k.name}`)
    }
    if (saved.length) await deps.notify(`Saved ${saved.join(', ')} to ${project.name}. Refer to it by name in chat.`)
    else await deps.notify('Nothing was saved.')
  }

  return { offerToSave, idle: () => capturing }
}
