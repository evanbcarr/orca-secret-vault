import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { credentialPlace, MAX_KEY_FILE, readKeyFile, removeKeyFile } from './keyfile'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'sv-kf-')))
const file = (name: string, text: string, mode = 0o600) => {
  const path = join(home, name)
  writeFileSync(path, text)
  chmodSync(path, mode)
  return path
}
const KEY = `ghp_${'E'.repeat(36)}`

test('a key file is read as one key, trimmed, and a loose one is flagged', () => {
  const tight = readKeyFile(file('tight', `${KEY}\n`), home)
  assert.deepEqual(tight.ok && { text: tight.text, loose: tight.looseMode }, { text: KEY, loose: false })
  const loose = readKeyFile(file('loose', `﻿${KEY}\r\n\r\n`, 0o644), home)
  assert.deepEqual(loose.ok && { text: loose.text, loose: loose.looseMode }, { text: KEY, loose: true })
  const viaHome = readKeyFile('~/tight', home)
  assert.equal(viaHome.ok && viaHome.text, KEY, '~/ is the home folder')
})

test('what is not one key in a plain file of the person’s own is refused', () => {
  const refused = (raw: unknown) => { const r = readKeyFile(raw, home); assert.equal(r.ok, false, String(raw)); return r.ok ? '' : r.error }
  refused(undefined)
  refused('relative/path')
  assert.match(refused(join(home, 'missing')), /does not exist/)
  assert.match(refused(home), /not a regular file/)
  assert.match(refused(file('empty', '  \n')), /empty/)
  assert.match(refused(file('env', 'A_KEY=value-one-111\nB_KEY=value-two-222\n')), /env file/)
  assert.match(refused(file('big', 'x'.repeat(MAX_KEY_FILE + 1))), /too large/)
  assert.match(refused(file('binary', `ab\0cd${KEY}`)), /not text/)
  mkdirSync(join(home, '.orca-secret'))
  assert.match(refused(file('.orca-secret/sock-data', KEY)), /holds credentials/)
  assert.equal(readKeyFile(file('one-line-with-equals', 'token=abcdef-ghijkl-123456'), home).ok, true, 'a single NAME=value line is one value, not an env file')
})

test('a link is followed to the real file, and the real path is what is reported', () => {
  const real = file('real-key', KEY)
  symlinkSync(real, join(home, 'alias'))
  const r = readKeyFile(join(home, 'alias'), home)
  assert.equal(r.ok && r.real, real)
  const inside = join(home, '.orca-secret', 'inner')
  writeFileSync(inside, KEY)
  symlinkSync(inside, join(home, 'sneaky'))
  const sneaky = readKeyFile(join(home, 'sneaky'), home)
  assert.equal(sneaky.ok, false, 'a link into the vault folder is refused by where it really points')
})

test('the places that hold credentials are refused, and so is an env file by its name', () => {
  for (const place of ['.ssh/id_ed25519', '.aws/credentials', '.gnupg/secring.gpg', '.kube/config', '.config/gcloud/credentials.db', 'Library/Keychains/login.keychain-db', 'Library/Application Support/orca/state.json', '.orca-secret/bin/x']) {
    assert.equal(credentialPlace(join(home, place), home), true, place)
  }
  for (const name of ['.env', '.env.local', '.env.production']) assert.equal(credentialPlace(join(home, 'project', name), home), true, name)
  for (const fine of ['.keys/openai', 'project/token.txt', 'project/environment', 'project/.envrc-notes']) assert.equal(credentialPlace(join(home, fine), home), false, fine)
  mkdirSync(join(home, '.ssh'), { recursive: true })
  if (process.platform === 'darwin') {
    for (const place of ['.SSH/id_ed25519', '.Aws/credentials', 'LIBRARY/Application Support/Orca/state.json', '.ENV']) assert.equal(credentialPlace(join(home, place), home), true, `${place} is the same place on a volume that ignores case`)
    assert.match((readKeyFile(join(home, '.SSH', 'id_test'), home) as { error: string }).error, /holds credentials|does not exist/, 'a differently-cased path to the ssh folder is not a way round')
  }
  assert.match((readKeyFile(file('.ssh/id_test', KEY), home) as { error: string }).error, /holds credentials/)
  assert.match((readKeyFile(file('.env', 'TOKEN=abcdef-ghijkl-123456'), home) as { error: string }).error, /holds credentials/)
})

test('a pipe or a link at the last step is refused, and a file read is checked on the open file', () => {
  const fifo = join(home, 'a-pipe')
  execFileSync('mkfifo', [fifo])
  assert.match((readKeyFile(fifo, home) as { error: string }).error, /not a regular file/, 'a pipe never holds the worker waiting')
  const real = file('target-key', KEY)
  const link = join(home, 'last-step-link')
  symlinkSync(real, link)
  assert.equal(readKeyFile(link, home).ok, true, 'a link is resolved first, then the real file is opened')
})

test('removing a key file deletes exactly the file that was read, and nothing that took its place', () => {
  const path = file('to-delete', KEY)
  const read = readKeyFile(path, home)
  assert.ok(read.ok)
  if (!read.ok) return
  assert.deepEqual(removeKeyFile(path, read.identity), { ok: true })
  assert.equal(existsSync(path), false)

  const changed = file('changed', KEY)
  const first = readKeyFile(changed, home)
  assert.ok(first.ok)
  if (!first.ok) return
  writeFileSync(changed, `${KEY}-changed-after-reading`)
  const result = removeKeyFile(changed, first.identity)
  assert.equal(result.ok, false)
  assert.equal(existsSync(changed), true, 'a file that changed after it was read is left alone')

  const swapped = file('swapped', KEY)
  const third = readKeyFile(swapped, home)
  assert.ok(third.ok)
  if (!third.ok) return
  const other = file('other-file', KEY)
  utimesSync(other, new Date(), new Date())
  execFileSync('rm', [swapped])
  symlinkSync(other, swapped)
  assert.equal(removeKeyFile(swapped, third.identity).ok, false, 'a link put in its place is not deleted')
  assert.equal(existsSync(other), true)
})
