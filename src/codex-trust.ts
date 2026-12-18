import { spawn } from 'node:child_process'

/** What marks a Codex hook as ours. Nothing else is ever trusted by this plugin. */
const OURS = 'orca-secret-guard'

export type TrustResult = { ok: true; trusted: number; already: number } | { ok: false; error: string }

type Listing = { key: string; command: string; currentHash: string; trustStatus: string; isManaged?: boolean }

/**
 * Codex ignores a new hook until it is trusted. Codex has an interface for a program to do that on a person's behalf (Orca uses it for its own
 * hooks): ask Codex to list its hooks, then ask it to record trust using the hash IT computed. This does that for this plugin's own key
 * check only, never another hook, and never with a hash of our own making.
 *
 * `command` is how to start `codex app-server`; tests pass a stand-in.
 */
export function trustOurCodexHook(options: { command?: string[]; cwd: string; timeoutMs?: number; /** The exact command line our hook is installed with. Anything else that merely mentions our name is left alone. */ hookCommand?: string }): Promise<TrustResult> {
  const timeoutMs = options.timeoutMs ?? 20_000
  // The login shell is how the plugin finds `codex`: Orca's own PATH lacks nvm and ~/.local/bin.
  const command = options.command ?? [process.env.SHELL || '/bin/zsh', '-lc', 'export PATH="$HOME/.local/bin:$PATH"; exec codex app-server']
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], cwd: options.cwd })
    } catch (error) {
      return resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    let done = false
    let buffer = ''
    let nextId = 0
    const waiting = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
    const finish = (result: TrustResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.kill()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'Codex did not answer in time' }), timeoutMs)
    child.on('error', (error) => finish({ ok: false, error: `could not start Codex: ${error.message}` }))
    child.on('close', () => finish({ ok: false, error: 'Codex closed before answering' }))
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        try {
          const m = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown }
          if (typeof m.id === 'number') waiting.get(m.id)?.(m)
        } catch {
          /* not a reply */
        }
      }
    })
    const write = (m: object) => child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`)
    const request = (method: string, params: unknown) =>
      new Promise<unknown>((ok, fail) => {
        const id = ++nextId
        waiting.set(id, (m) => (m.error ? fail(new Error(JSON.stringify(m.error).slice(0, 200))) : ok(m.result)))
        write({ id, method, params })
      })
    const listOurs = async (): Promise<Listing[]> => {
      const result = (await request('hooks/list', { cwds: [options.cwd] })) as { data?: { hooks?: Listing[] }[] }
      return (result.data ?? []).flatMap((d) => d.hooks ?? []).filter((h) => typeof h.command === 'string' && (options.hookCommand ? h.command === options.hookCommand : h.command.includes(OURS)) && h.isManaged !== true)
    }
    void (async () => {
      try {
        await request('initialize', {
          clientInfo: { name: 'secret_vault', title: 'Secret Vault', version: '0.1.0' },
          capabilities: { experimentalApi: true, requestAttestation: false, mcpServerOpenaiFormElicitation: false, extensions: {} }
        })
        write({ method: 'initialized' })
        const found = await listOurs()
        // When the exact command is known, not finding it means Codex is not seeing our hook as we installed it: that is not a success.
        if (options.hookCommand && found.length === 0) return finish({ ok: false, error: 'Codex did not list the key check hook as installed (is it using a different command line?)' })
        const pending = found.filter((h) => h.trustStatus !== 'trusted' && typeof h.currentHash === 'string')
        if (pending.length > 0) {
          const value = Object.fromEntries(pending.map((h) => [h.key, { trusted_hash: h.currentHash }]))
          await request('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }], reloadUserConfig: true })
          const verified = await listOurs()
          const left = verified.filter((h) => h.trustStatus !== 'trusted').length
          if (left > 0) return finish({ ok: false, error: `${left} key check hook(s) are still untrusted after asking Codex` })
        }
        finish({ ok: true, trusted: pending.length, already: found.length - pending.length })
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })()
  })
}
