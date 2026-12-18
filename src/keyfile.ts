import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, sep } from 'node:path'

/** The most a key file may hold. A key is a few hundred characters; a private key in PEM form is a few thousand. */
export const MAX_KEY_FILE = 16 * 1024

/** Which file was read, so that a later delete can tell whether it is still that file. */
export type FileIdentity = { dev: number; ino: number; size: number; mtimeMs: number }

export type KeyFile = { ok: true; real: string; text: string; looseMode: boolean; identity: FileIdentity } | { ok: false; error: string }

const refuse = (error: string): KeyFile => ({ ok: false, error })

/** A file made of NAME=value lines is an env file with several keys in it, not one key. */
const looksLikeEnvFile = (text: string) => {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
  return lines.length > 1 && lines.every((l) => /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(l))
}

/** Places that hold the person's own credentials. A key an agent has just made is not kept there, so naming one is refused. */
const CREDENTIAL_FOLDERS = ['.ssh', '.gnupg', '.aws', '.kube', '.config/gcloud', 'Library/Keychains', 'Library/Application Support/orca', '.orca-secret']

// macOS volumes ignore case, so ~/.SSH is the ssh folder: paths are compared in lower case.
const fold = (text: string) => (process.platform === 'darwin' ? text.toLowerCase() : text)
const within = (path: string, root: string) => fold(path) === fold(root) || fold(path).startsWith(fold(root + sep))

export const credentialPlace = (real: string, home: string): boolean =>
  CREDENTIAL_FOLDERS.some((folder) => within(real, join(home, folder))) || /^\.env(\.|$)/i.test(basename(real))

/**
 * Reads one key from a file the agent named, so the value goes from the file to the vault and never through the agent. The file is opened once,
 * without following a final link, and everything is checked on that open file, so it cannot be swapped between the check and the read. It must be a
 * plain file of the person's own, of reasonable size, outside the places that hold credentials. `looseMode` says other users could read it.
 */
export function readKeyFile(raw: unknown, home = homedir()): KeyFile {
  if (typeof raw !== 'string' || raw.trim() === '') return refuse('Give the full path of the file.')
  let path = raw.trim()
  if (path === '~' || path.startsWith('~/')) path = join(home, path.slice(1))
  if (!isAbsolute(path) || path.includes('\0')) return refuse('Give the full path of the file, starting with / or ~/.')
  let real: string
  try {
    real = realpathSync.native(path)
  } catch {
    return refuse('That file does not exist.')
  }
  if (credentialPlace(real, home)) {
    return refuse('That is in a place that holds credentials (an ssh, cloud or env file, the keychain, or the vault itself), not a key file made for this. Put the key in a file of its own, for example ~/.keys/NAME.')
  }
  let fd: number
  try {
    // O_NONBLOCK so that a pipe or device cannot hold the worker waiting; O_NOFOLLOW so that a link swapped in at the last moment is refused.
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return refuse('That file could not be opened.')
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return refuse('That is not a regular file.')
    if (info.size === 0) return refuse('That file is empty.')
    if (info.size > MAX_KEY_FILE) return refuse(`That file is over ${MAX_KEY_FILE / 1024} KB, too large to be a key.`)
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return refuse('That file belongs to another user.')
    const buffer = Buffer.alloc(MAX_KEY_FILE + 1)
    let length = 0
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null)
      if (n === 0) break
      length += n
      if (length > MAX_KEY_FILE) return refuse(`That file is over ${MAX_KEY_FILE / 1024} KB, too large to be a key.`)
    }
    const text = buffer.subarray(0, length).toString('utf8')
    if (text.includes('\0')) return refuse('That file is not text.')
    const key = text.replace(/^﻿/, '').replace(/\s+$/, '')
    if (key === '') return refuse('That file is empty.')
    if (looksLikeEnvFile(key)) return refuse('That looks like an env file with several variables. Put one key in a file of its own, or use the panel’s paste button.')
    return { ok: true, real, text: key, looseMode: (info.mode & 0o077) !== 0, identity: { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs } }
  } finally {
    closeSync(fd)
  }
}

/** Deletes the file only if it is still the one that was read: a plain file with the same device, inode, size and modification time. */
export function removeKeyFile(real: string, identity: FileIdentity): { ok: true } | { ok: false; error: string } {
  let now
  try {
    now = lstatSync(real)
  } catch {
    return { ok: false, error: 'the file is already gone' }
  }
  if (!now.isFile() || now.dev !== identity.dev || now.ino !== identity.ino || now.size !== identity.size || now.mtimeMs !== identity.mtimeMs) {
    return { ok: false, error: 'the file changed after it was read, so it was left alone' }
  }
  unlinkSync(real)
  return { ok: true }
}
