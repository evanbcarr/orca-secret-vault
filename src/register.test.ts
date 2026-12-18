import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'orca/testing'
import { memoAsync } from './memo'
import { claudeRegistered } from './register'

test('Claude Code’s registration is read from its own config, without the slow `claude mcp list`', () => {
  const home = mkdtempSync(join(tmpdir(), 'sv-claude-'))
  assert.equal(claudeRegistered(home), undefined, 'no config file: cannot tell')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } }, projects: { '/p': { mcpServers: { 'secret-vault': {} } } } }))
  assert.equal(claudeRegistered(home), false, 'a project-scoped entry is not the user-scope one')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'secret-vault': { command: 'node' } } }))
  assert.equal(claudeRegistered(home), true)
  writeFileSync(join(home, '.claude.json'), '{ not json')
  assert.equal(claudeRegistered(home), undefined, 'an unreadable config is "cannot tell", never a guess')
})

test('a slow check runs once, is shared by callers that arrive while it runs, and is kept only for its time', async () => {
  let runs = 0
  let clock = 1000
  let release: () => void = () => {}
  const memo = memoAsync(() => new Promise<number>((resolve) => { runs++; release = () => resolve(runs) }), 500, () => clock)
  const [a, b] = [memo.get(), memo.get()]
  assert.equal(runs, 1, 'two callers at once share one run')
  release()
  assert.deepEqual(await Promise.all([a, b]), [1, 1])
  assert.equal(await memo.get(), 1, 'within the time, the kept result')
  assert.equal(runs, 1)
  clock += 600
  const again = memo.get()
  release()
  assert.equal(await again, 2, 'after the time, a fresh run')
  memo.clear()
  const third = memo.get()
  release()
  assert.equal(await third, 3, 'clear forces a fresh run')
})
