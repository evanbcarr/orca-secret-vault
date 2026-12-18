import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

const BUNDLED = '/Applications/Orca.app/Contents/Resources/bin/orca'
const FALLBACK_KEY = 'local.secret-vault'

function orca(args: string[]): Promise<string> {
  const bin = existsSync(BUNDLED) ? BUNDLED : 'orca'
  return new Promise((resolve, reject) =>
    execFile(bin, args, { timeout: 15_000, maxBuffer: 4 << 20 }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr || error.message).trim().slice(0, 200))) : resolve(stdout)
    )
  )
}

let cachedKey: string | undefined

/** The key Orca knows this plugin by: `local.` for a dev folder, the publisher's name once installed. */
async function pluginKey(): Promise<string> {
  if (cachedKey) return cachedKey
  try {
    const parsed = JSON.parse(await orca(['plugin', 'list', '--json'])) as { result?: { plugins?: { pluginKey: string }[] } }
    const found = parsed.result?.plugins?.map((p) => p.pluginKey).find((k) => /^[a-z0-9-]+\.secret-vault$/.test(k))
    cachedKey = found ?? FALLBACK_KEY
  } catch {
    cachedKey = FALLBACK_KEY
  }
  return cachedKey
}

/** Orca has no host call for showing a panel, so this asks Orca's own CLI, as `orca plugin open` does. */
export async function openPanel(): Promise<void> {
  await orca(['plugin', 'open', await pluginKey(), '--panel', 'vault'])
}
