import { strict as assert } from 'node:assert'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'orca/testing'
import { classify, FORMATS } from './formats'
import { hasSecretLiteral } from './guard'

// The guard script cannot import TypeScript, so it carries its own short list of key shapes for when the vault is down. These tests
// keep that list, the tool-call guard and the format table saying the same thing about the same keys.
const A = (n: number) => 'A'.repeat(n)
const SAMPLES = [
  `sk-ant-api03-${A(93)}AA`, `sk-ant-admin01-${A(93)}AA`, `sk-proj-${A(80)}`, `sk-admin-${A(60)}`, `sk-or-v1-${'0123456789abcdef'.repeat(4)}`,
  `xai-${A(80)}`, `gsk_${A(52)}`, `ghp_${A(36)}`, `github_pat_${A(82)}`, `AKIA${A(16)}`, `AIza${A(35)}`, `sk_live_${A(24)}`,
  `xoxb-1234567890123-1234567890123${'a'.repeat(24)}`, `hf_${'a'.repeat(34)}`, `npm_${'a'.repeat(36)}`, `pplx-${A(48)}`
]

const SHAPES_FILE = new URL('../bin/key-shapes.json', import.meta.url)

/** What the guard script reads when the vault cannot be reached: every format in the table, as plain pattern text. */
const expectedShapes = () => FORMATS.map((f) => ({ id: f.id, source: f.pattern.source.replace(/^\^/, '').replace(/\$$/, ''), flags: f.pattern.flags.replace(/[gy]/g, '') }))

test('the guard script carries every format in the table, and says so when the table changes', () => {
  if (process.env.UPDATE_SHAPES) writeFileSync(SHAPES_FILE, `${JSON.stringify(expectedShapes(), null, 2)}\n`)
  const onDisk = JSON.parse(readFileSync(SHAPES_FILE, 'utf8'))
  assert.deepEqual(onDisk, expectedShapes(), 'bin/key-shapes.json is out of date: run the tests once with UPDATE_SHAPES=1')
})

test('with the vault down, the guard script holds back every sample key of every format', () => {
  const shapes = (JSON.parse(readFileSync(SHAPES_FILE, 'utf8')) as { source: string; flags: string }[]).map((f) => new RegExp(`(?<![\\w-])(?:${f.source})(?![\\w-])`, f.flags))
  for (const sample of SAMPLES) assert.ok(shapes.some((shape) => shape.test(sample)), `not held back: ${sample.slice(0, 12)}…`)
  assert.ok(shapes.some((shape) => shape.test(`glpat-${'a'.repeat(20)}`)), 'a GitLab token is held back')
})

test('every sample key is also held back by the tool-call guard', () => {
  for (const sample of SAMPLES) assert.equal(hasSecretLiteral(sample), true, sample.slice(0, 12))
  for (const sample of SAMPLES) assert.equal(classify(sample).state, 'valid', sample.slice(0, 12))
})
