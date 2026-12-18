import { tmpdir } from 'node:os'
import { createMasker, variantsOf } from '../bin/lib.mjs'
import { commandHash, resolvePolicy } from './model'
import { fetchWithBody, checkAuth, checkHeaders, checkTarget, credentialHeaders, MAX_BODY_IN, MAX_BODY_OUT, MAX_REDIRECTS, METHODS, readBody, SHOWN_HEADERS } from './web'
import { clientLabel } from './agents'
import { APPROVAL_TIMEOUT_NOTE, HOUR, KEYSTORE_WAIT, MIN_VALUE, fail, hasGrant, setGrant, valueKey, withinTime, type Core, type Response } from './vault-core'
import type { Request, VaultDeps, WebResponse } from './vault'

/** The web request, the redaction self-test and the status report: agent operations that do not change what is stored. */
export function createWeb(core: Core) {
  const { deps, serial, grants, readMeta, writeMeta, readPolicy, audit } = core

  /** A web request with the key added here. The agent chooses the address, but the owner decides which sites a key may reach. */
  async function http(pid: string, projectName: string, req: Extract<Request, { op: 'http' }>): Promise<Response> {
    const agent = req.agent ?? 'unknown'
    const terminal = req.terminal
    const metaAll = await readMeta(pid)
    const meta = metaAll[req.name]
    if (!meta) return fail(`${String(req.name).slice(0, 80)} is not saved for ${projectName}. Request it first.`)
    const policy = resolvePolicy(await readPolicy(pid), meta.override, await deps.defaults())
    const now = deps.now()
    // A request that is refused before anything is sent is still recorded, by site only, so an agent probing for a local address shows up.
    const refuse = async (outcome: string, message: string, site = '') => {
      await audit(pid, policy.audit, { name: req.name, action: 'denied', agent, terminal, outcome, site })
      return fail(message)
    }
    const raw = String(req.url ?? '')
    const target = checkTarget(raw)
    if (!target.ok) {
      let site = ''
      try { site = new URL(raw).host.toLowerCase().slice(0, 80) } catch { /* not an address at all */ }
      return refuse('address refused', target.error, site)
    }
    const host = target.url.host.toLowerCase()
    const method = String(req.method ?? 'GET').toUpperCase()
    if (!METHODS.includes(method)) return refuse('method refused', `The method must be one of ${METHODS.join(', ')}.`, host)
    const auth = checkAuth(req.auth)
    if (!auth.ok) return refuse('auth refused', auth.error, host)
    const extra = checkHeaders(req.headers, auth.auth)
    if (!extra.ok) return refuse('header refused', extra.error, host)
    if (req.body !== undefined && (typeof req.body !== 'string' || req.body.length > MAX_BODY_IN)) return refuse('body refused', 'The body must be text of at most 1 MB.', host)
    if (req.body !== undefined && (method === 'GET' || method === 'HEAD')) return refuse('body refused', `A ${method} request has no body.`, host)
    const hash = commandHash([method, host, target.url.pathname], undefined)
    const deny = async (outcome: string, message: string) => {
      await audit(pid, policy.audit, { name: req.name, action: 'denied', agent, terminal, outcome, site: host, hash })
      return fail(message)
    }
    if (meta.expiresAt !== undefined && meta.expiresAt <= now) return deny('expired', `${req.name} is expired; ask the user to replace it.`)
    // A command allowlist is a promise that the key only ever runs the listed programs. A web request is not one of them.
    if (policy.allow !== null) return deny('has a command allowlist', `${req.name} has a command allowlist, so it cannot be used for web requests. The owner can change this in the Secret Vault panel.`)

    const knownHost = (meta.hosts ?? []).includes(host)
    const granted = hasGrant(grants, pid, req.name, policy.approval, now)
    const needsApproval = policy.approval !== 'off' && !granted
    let approvedWith: string | undefined
    if (!knownHost || needsApproval) {
      const choices = ['Allow once']
      if (!knownHost) choices.push(`Always allow ${host} for this key`)
      else if (policy.approval === 'session' || policy.approval === 'hour') choices.push(policy.approval === 'session' ? 'Allow for this session' : 'Allow for 1 hour')
      choices.push('Deny')
      const answer = await deps.choose({
        title: `Secret Vault: ${projectName}`,
        message: `${clientLabel(agent)} wants to send ${req.name} to ${host}.\n\n${method} ${host}${target.url.pathname.slice(0, 120)}\n\n${knownHost ? '' : 'This key has not been sent to that site before.\n\n'}${APPROVAL_TIMEOUT_NOTE}`,
        choices
      })
      if (!answer || answer === 'Deny') return deny(answer ? 'owner denied' : 'no answer', 'The owner did not approve sending this key to that site.')
      approvedWith = answer
    }

    // Everything that decides whether this request is allowed is checked again, and the value is read, in one step under the lock every save
    // also takes: an answer cannot attach to a key that was replaced after the dialog opened, a policy or site change is seen, and the
    // value read is the one the checks were made against.
    const taken = await serial(async (): Promise<{ value: string } | { error: string }> => {
      const fresh = await readMeta(pid)
      const m = fresh[req.name]
      const t = deps.now()
      if (!m) return { error: `${req.name} was removed. Ask again.` }
      if (m.rev !== meta.rev) return { error: `${req.name} was changed while this was waiting, so the approval was not used. Ask again.` }
      if (m.expiresAt !== undefined && m.expiresAt <= t) return { error: `${req.name} is expired; ask the user to replace it.` }
      const p = resolvePolicy(await readPolicy(pid), m.override, await deps.defaults())
      if (p.allow !== null) return { error: `${req.name} now has a command allowlist, so it cannot be used for web requests.` }
      const onList = (m.hosts ?? []).includes(host)
      const grantedNow = hasGrant(grants, pid, req.name, p.approval, t)
      if (!approvedWith && ((!onList) || (p.approval !== 'off' && !grantedNow))) return { error: `${req.name} now needs approval for ${host} (a setting changed while this ran). Ask again.` }
      const value = await withinTime(deps.secrets.get(valueKey(pid, req.name)), KEYSTORE_WAIT)
      if (value === undefined) return { error: `The key store did not answer in time while reading ${req.name}. Try again.` }
      if (value === null) return { error: `${req.name} is listed but missing from the store.` }
      if (value.length < MIN_VALUE) return { error: `${req.name} is shorter than ${MIN_VALUE} characters, too short to hide reliably in output. Ask the user to replace it.` }
      if (approvedWith) {
        if (approvedWith.startsWith('Always allow') && !onList) {
          m.hosts = [...(m.hosts ?? []), host]
          await writeMeta(pid, fresh)
        }
        if (approvedWith === 'Allow for this session') setGrant(grants, pid, req.name, p.approval, p.approval === 'hour' ? t + HOUR : Number.MAX_SAFE_INTEGER)
        if (approvedWith === 'Allow for 1 hour') setGrant(grants, pid, req.name, p.approval, t + HOUR)
      }
      return { value }
    })
    if ('error' in taken) return fail(taken.error)
    const value = taken.value
    if (approvedWith) await audit(pid, policy.audit, { name: req.name, action: 'approved', agent, terminal, outcome: approvedWith.startsWith('Always allow') ? 'always allow site' : approvedWith, site: host, hash })
    const send = deps.fetch ?? fetchWithBody
    let current = target.url
    let verb = method
    let body = req.body
    let res: WebResponse | undefined
    let failure: string | undefined
    let text = ''
    let truncated = false
    // One deadline covers the whole exchange, the body included, so a site that stops sending cannot hold the request open.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        try {
          res = await send(current.toString(), { method: verb, headers: { ...extra.headers, ...credentialHeaders(auth.auth, value) }, body, redirect: 'manual', signal: controller.signal })
        } catch {
          failure = controller.signal.aborted ? 'The site did not answer within 30 seconds.' : 'The request could not be made (the site could not be reached).'
          break
        }
        const where = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
        if (!where) break
        let next: URL
        try { next = new URL(where, current) } catch { break }
        // The key follows a redirect only to the very same site. Anywhere else the answer is handed back with the address, and the agent may ask again.
        if (next.protocol !== 'https:' || next.host.toLowerCase() !== host || hop === MAX_REDIRECTS) break
        if (res.status === 301 || res.status === 302 || res.status === 303) { if (verb !== 'HEAD') verb = 'GET'; body = undefined }
        await res.body?.getReader().cancel().catch(() => {})
        current = next
      }
      if (res) {
        try {
          ;({ text, truncated } = await readBody(res, MAX_BODY_OUT))
        } catch {
          res = undefined
          failure = controller.signal.aborted ? 'The site stopped answering within 30 seconds.' : 'The answer could not be read.'
        }
      }
    } finally {
      clearTimeout(timer)
    }
    await serial(async () => {
      const fresh = await readMeta(pid)
      if (fresh[req.name]) fresh[req.name].lastUsedAt = deps.now()
      await writeMeta(pid, fresh)
    })
    if (!res) {
      await audit(pid, policy.audit, { name: req.name, action: 'http', agent, terminal, outcome: 'no answer', site: host, hash })
      return fail(failure ?? 'The request failed.')
    }
    const mask = (input: string) => {
      const m = createMasker({ [req.name]: value }, { harden: true })
      return m.push(input) + m.flush()
    }
    const headers: Record<string, string> = {}
    for (const name of SHOWN_HEADERS) {
      const v = res.headers.get(name)
      if (v) headers[name] = mask(v).slice(0, 500)
    }
    await audit(pid, policy.audit, { name: req.name, action: 'http', agent, terminal, outcome: `${method} ${res.status}`, site: host, hash })
    return { ok: true, status: res.status, statusText: mask(String(res.statusText ?? '')).slice(0, 80), headers, body: mask(text), truncated, site: host }
  }

  /** Runs a made-up key through the real command path and checks that no form of it comes back. Never touches a saved key. */
  async function selftest(): Promise<Response> {
    const value = `sk-selftest-${Math.random().toString(36).slice(2, 14)}${Math.random().toString(36).slice(2, 14)}`
    const harden = await deps.hardenedMasking()
    const forms: [string, string][] = [
      ['plain', '"$SELFTEST"'],
      ['reversed', '"$(printf %s "$SELFTEST" | rev)"'],
      ['base64', '"$(printf %s "$SELFTEST" | base64)"'],
      ['hex', '"$(printf %s "$SELFTEST" | xxd -p | tr -d "\\n")"'],
      ['spaced', '"$(printf %s "$SELFTEST" | sed "s/./& /g")"']
    ]
    const result = await deps.run({ shell: forms.map(([label, expr]) => `printf '%s\\n' "${label}: "${expr}`).join('\n'), values: { SELFTEST: value }, cwd: tmpdir(), harden, timeoutMs: 20_000 })
    const lines = result.output.split('\n')
    const leaked = forms.map(([label]) => label).filter((label) => {
      const line = lines.find((l) => l.startsWith(`${label}: `)) ?? ''
      return variantsOf(value).some((form) => line.includes(form))
    })
    // With encoded-copy masking switched off, only the plain value is promised.
    const promised = harden ? leaked : leaked.filter((l) => l === 'plain')
    return { ok: true, passed: promised.length === 0 && result.code === 0, encodedMasking: harden, checked: forms.map(([label]) => label), leaked: promised, exit: result.code }
  }

  async function hookStatus(): Promise<Response> {
    const agents = deps.agentSetup ? await deps.agentSetup() : []
    return { ok: true, running: true, saveCaught: await deps.saveCaught(), agents }
  }

  return { http, selftest, hookStatus }
}
