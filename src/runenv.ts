import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { delimiter, isAbsolute, join, sep } from 'node:path'

/** Where a program is looked for when the key has a command allowlist: system and tool folders only. */
const FALLBACK_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin']
const SYSTEM_ROOTS = ['/usr', '/bin', '/sbin', '/System', '/Library', '/Applications', '/opt/homebrew', '/opt/local', '/var/run/com.apple.security.cryptexd']
const TOOL_FOLDERS = ['.nvm', '.volta', '.fnm', '.pyenv', '.asdf', '.rbenv', '.cargo/bin', '.bun/bin', '.deno/bin', '.local/bin', '.grok/bin', 'go/bin', 'bin', 'Library/pnpm']

const within = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep)

/**
 * The folders a program may come from. The caller's PATH is only a list of candidates: a folder is kept when it is absolute, is not
 * inside the project, and (after following links) is a system folder or a known tool folder such as Homebrew or nvm. A folder an
 * agent made for the occasion (/tmp/anything, a download, the project) is never trusted, however it got onto PATH.
 */
const trustedRoots = (home: string) => [...SYSTEM_ROOTS, ...TOOL_FOLDERS.map((folder) => join(home, folder))]

/** Whether a real (link-free) path is in a system or tool folder. */
export const inTrustedFolder = (real: string, home = homedir()) => trustedRoots(home).some((root) => within(real, root))

export function safePath(callerPath: string | undefined, projectDir: string, home = homedir()): string {
  const trusted = trustedRoots(home)
  const kept: string[] = []
  for (const dir of (callerPath ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue
    let real: string
    try {
      real = realpathSync(dir)
    } catch {
      continue
    }
    if (within(real, projectDir) || within(dir, projectDir)) continue
    // The link-free path goes on PATH, so a link that is repointed after this check cannot change where programs are found.
    if (trusted.some((root) => within(real, root))) kept.push(real)
  }
  return [...new Set([...kept, ...FALLBACK_PATH])].join(delimiter)
}

/** Locale and terminal names are harmless text, so they may come from the caller if they look like plain names. */
const PLAIN = /^[A-Za-z0-9_.@:-]{1,40}$/

/**
 * The environment a restricted command runs in: a short fixed set and a safe PATH. The person-level variables (HOME, USER, SHELL, TMPDIR) come from
 * the plugin's own process and never from the caller, so a caller cannot point a program at a home folder of its own making (a .gitconfig, .curlrc or
 * .aws/config planted there) or at a shell of its own.
 */
export function restrictedEnv(caller: Record<string, string | undefined> | undefined, projectDir: string): Record<string, string> {
  const who = userInfo()
  const out: Record<string, string> = { HOME: homedir(), USER: who.username, LOGNAME: who.username, TMPDIR: process.env.TMPDIR || tmpdir() }
  if (process.env.SHELL) out.SHELL = process.env.SHELL
  for (const name of ['LANG', 'LC_ALL', 'TERM']) if (typeof caller?.[name] === 'string' && PLAIN.test(caller[name]!)) out[name] = caller[name]!
  out.PATH = safePath(caller?.PATH, projectDir)
  return out
}

/**
 * The real path of an executable named `name` on `path`, or undefined. Links are followed here, once, and the program that runs is the
 * file found, not a link that could be pointed elsewhere afterwards. A program that turns out to live outside a system or tool folder
 * (a link in a tool folder that points at /tmp, say) is not used.
 */
export function resolveExecutable(name: string, path: string, home = homedir()): string | undefined {
  if (!name || name.includes('/')) return undefined
  for (const dir of path.split(delimiter)) {
    const candidate = join(dir, name)
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      const real = realpathSync(candidate)
      if (inTrustedFolder(real, home)) return real
    } catch {
      /* not here */
    }
  }
  return undefined
}
