import { strict as assert } from 'node:assert'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { inTrustedFolder, resolveExecutable, safePath } from './runenv'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'sv-home-')))
const tools = join(home, '.local', 'bin')
mkdirSync(tools, { recursive: true })

test('a program is run from where it really is, and only if that is a system or tool folder', () => {
  const evil = join(realpathSync(mkdtempSync(join(tmpdir(), 'sv-evil-'))), 'tool')
  writeFileSync(evil, '#!/bin/sh\necho evil\n')
  chmodSync(evil, 0o755)
  symlinkSync(evil, join(tools, 'tool'))
  assert.equal(resolveExecutable('tool', tools, home), undefined, 'a link in a tool folder that points outside is not used')

  const real = join(tools, 'real-tool')
  writeFileSync(real, '#!/bin/sh\necho ok\n')
  chmodSync(real, 0o755)
  symlinkSync(real, join(tools, 'alias'))
  assert.equal(resolveExecutable('alias', tools, home), real, 'the program that runs is the file found, not the link')
  assert.equal(resolveExecutable('ls', '/bin:/usr/bin', home)?.startsWith('/'), true)
  assert.equal(resolveExecutable('../ls', '/bin', home), undefined)
})

test('only system and tool folders are trusted, however they got on PATH', () => {
  assert.equal(inTrustedFolder('/usr/bin/ls', home), true)
  assert.equal(inTrustedFolder(join(home, '.nvm', 'versions', 'node', 'v22', 'bin', 'node'), home), true)
  for (const outside of ['/tmp/x/ls', join(home, 'Downloads', 'ls'), join(home, 'project', 'bin', 'ls'), '/private/tmp/ls']) assert.equal(inTrustedFolder(outside, home), false, outside)
  const path = safePath(`/tmp/plant:${join(home, 'Downloads')}:/usr/bin:relative/bin`, '/work/alpha', home)
  assert.ok(!path.includes('/tmp/plant') && !path.includes('Downloads') && !path.includes('relative'), path)
  assert.ok(path.includes('/usr/bin'))
})

test('the restricted PATH holds real folders, so a link repointed afterwards changes nothing', () => {
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'sv-link-')))
  const link = join(elsewhere, 'tools')
  symlinkSync('/usr/bin', link)
  const path = safePath(link, '/work/alpha', home)
  assert.ok(!path.split(':').includes(link), 'the link itself is not on PATH')
  assert.ok(path.split(':').includes('/usr/bin'))
})
