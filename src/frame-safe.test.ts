import { strict as assert } from 'node:assert'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'orca/testing'

// The panel runs in a browser frame. A Node import anywhere in its runtime graph makes Orca refuse to load it.
const SRC = dirname(fileURLToPath(import.meta.url))

function runtimeImports(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  const found: string[] = []
  for (const m of text.matchAll(/^\s*(?:import|export)\s+(type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
    if (!m[1]) found.push(m[2]) // `import type` is erased and never loaded
  }
  return found
}

function graph(entry: string, seen = new Set<string>()): Set<string> {
  seen.add(entry)
  for (const spec of runtimeImports(entry)) {
    if (!spec.startsWith('.')) continue
    const base = join(dirname(entry), spec)
    const next = [base, `${base}.ts`, `${base}.tsx`].find((p) => existsSync(p) && /\.tsx?$/.test(p))
    if (next && !seen.has(next)) graph(next, seen)
  }
  return seen
}

test('the panel never loads a Node module', () => {
  const files = [...graph(join(SRC, 'panel.tsx'))]
  assert.ok(files.length >= 2, 'the panel should import at least rules.ts')
  for (const file of files) {
    for (const spec of runtimeImports(file)) {
      assert.ok(!spec.startsWith('node:') && !['fs', 'path', 'crypto', 'net', 'os', 'child_process'].includes(spec), `${file} imports ${spec}`)
    }
  }
})
