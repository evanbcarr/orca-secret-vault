import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const START = '<!-- secret-vault:start -->'
export const END = '<!-- secret-vault:end -->'

export type Mode = 'cli' | 'mcp'

export function blockFor(mode: Mode): string {
  const body =
    mode === 'mcp'
      ? [
          'Never ask the user to paste an API key, token or password into chat, and never echo one.',
          'If you need a secret, call the `request_secret` tool with its name (for example OPENAI_API_KEY).',
          'It opens a private prompt for the user. Then run commands that need it with the',
          '`run_with_secrets` tool. Do not read .env files or print environment variables.',
          'To store a key you just created, write it to a file only the user can read (umask 077) and call `save_secret_from_file`; never print it.'
        ]
      : [
          'Never ask the user to paste an API key, token or password into chat, and never echo one.',
          'If you need a secret, run `~/.orca-secret/bin/orca-secret request NAME --why "<reason>"`.',
          'It opens a private prompt for the user. Then run commands that need it as',
          '`~/.orca-secret/bin/orca-secret run --only NAME -- <command>`.',
          'Do not read .env files or print environment variables.',
          'To store a key you just created, write it to a file only the user can read (umask 077) and run `~/.orca-secret/bin/orca-secret save-file NAME PATH`; never print it.'
        ]
  return [START, ...body, END].join('\n')
}

const BLOCK = new RegExp(`\\n?${START}[\\s\\S]*?${END}\\n?`, 'g')

/** Adds the block at the end, or replaces the one already there. Idempotent. */
export function applyBlock(text: string, block: string): string {
  const stripped = removeBlock(text).replace(/\s+$/, '')
  return `${stripped}${stripped ? '\n\n' : ''}${block}\n`
}

export function removeBlock(text: string): string {
  return text.replace(BLOCK, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '')
}

/** Global instruction files, one per agent the owner runs. */
export function targets(home: string): { agent: string; path: string }[] {
  return [
    { agent: 'claude', path: join(home, '.claude', 'CLAUDE.md') },
    { agent: 'codex', path: join(home, '.codex', 'AGENTS.md') },
    { agent: 'grok', path: join(home, '.grok', 'AGENTS.md') }
  ]
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.secret-vault.tmp`
  writeFileSync(temp, text)
  renameSync(temp, path)
}

export function install(home: string, mode: Mode): string[] {
  const done: string[] = []
  for (const t of targets(home)) {
    const current = existsSync(t.path) ? readFileSync(t.path, 'utf8') : ''
    write(t.path, applyBlock(current, blockFor(mode)))
    done.push(t.path)
  }
  return done
}

export function uninstall(home: string): string[] {
  const done: string[] = []
  for (const t of targets(home)) {
    if (!existsSync(t.path)) continue
    const current = readFileSync(t.path, 'utf8')
    if (!current.includes(START)) continue
    write(t.path, removeBlock(current))
    done.push(t.path)
  }
  return done
}
