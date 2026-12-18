import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { applyBlock, blockFor, install, removeBlock, START, uninstall } from './instructions'

test('applying twice leaves one block; removing restores the text', () => {
  const original = '# My rules\n\nBe kind.\n'
  const once = applyBlock(original, blockFor('cli'))
  const twice = applyBlock(once, blockFor('cli'))
  assert.equal(once, twice)
  assert.equal(twice.split(START).length - 1, 1)
  assert.equal(removeBlock(twice).trimEnd(), original.trimEnd())
})

test('switching mode replaces the block instead of adding another', () => {
  const next = applyBlock(applyBlock('x\n', blockFor('cli')), blockFor('mcp'))
  assert.equal(next.split(START).length - 1, 1)
  assert.match(next, /request_secret/)
  assert.doesNotMatch(next, /orca-secret request/)
})

test('install and uninstall touch the three agent files and keep existing content', () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-home-'))
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# Mine\nkeep this\n')
  const written = install(home, 'cli')
  assert.equal(written.length, 3)
  assert.match(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'), /keep this[\s\S]*secret-vault:start/)
  assert.ok(existsSync(join(home, '.codex', 'AGENTS.md')) && existsSync(join(home, '.grok', 'AGENTS.md')))
  uninstall(home)
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8').trimEnd(), '# Mine\nkeep this')
  assert.doesNotMatch(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8'), /secret-vault/)
})
