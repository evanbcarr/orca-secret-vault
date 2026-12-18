import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { MAX_ENTRIES, parseKeyText } from './envparse'

const names = (text: string) => parseKeyText(text).entries.map((e) => [e.name, e.value])

test('the owner’s example: a name, a space, then a value', () => {
  assert.deepEqual(names('OPEN_AI_KEY askfjdlsakfjdlsafjlsdflas'), [['OPEN_AI_KEY', 'askfjdlsakfjdlsafjlsdflas']])
})

test('every common way of writing NAME and value', () => {
  assert.deepEqual(names('A_KEY=abc123'), [['A_KEY', 'abc123']])
  assert.deepEqual(names('export A_KEY="abc 123"'), [['A_KEY', 'abc 123']])
  assert.deepEqual(names("A_KEY='abc123'"), [['A_KEY', 'abc123']])
  assert.deepEqual(names('A_KEY: abc123'), [['A_KEY', 'abc123']])
  assert.deepEqual(names('a-key = abc=123=='), [['A_KEY', 'abc=123==']], 'names are tidied, = inside a value is kept')
  assert.deepEqual(names('A_KEY   https://example.test/a:b'), [['A_KEY', 'https://example.test/a:b']])
})

test('a whole .env block: comments and blank lines are skipped, windows line endings work', () => {
  const block = '# my keys\r\n\r\nFIRST=one\r\nexport SECOND="two"\r\n  THIRD = three  \r\n'
  assert.deepEqual(names(block), [['FIRST', 'one'], ['SECOND', 'two'], ['THIRD', 'three']])
})

test('a lone key is named from its shape, and only when its shape is recognized', () => {
  const anthropic = `sk-ant-api03-${'A'.repeat(93)}AA`
  const r = parseKeyText(anthropic)
  assert.deepEqual(r.entries.map((e) => e.name), ['ANTHROPIC_API_KEY'])
  const unknown = parseKeyText('justonerandomtoken')
  assert.deepEqual(unknown.entries, [])
  assert.match(unknown.problems[0].reason, /needs a name/)
})

test('a usual name is suggested, never applied', () => {
  const openai = `sk-proj-${'A'.repeat(80)}`
  const [e] = parseKeyText(`OPEN_AI_KEY ${openai}`).entries
  assert.equal(e.name, 'OPEN_AI_KEY')
  assert.equal(e.suggested, 'OPENAI_API_KEY')
  const [same] = parseKeyText(`OPENAI_API_KEY ${openai}`).entries
  assert.equal(same.suggested, undefined)
})

test('bad lines are reported by number and reason, and never echo the text', () => {
  const secret = 'sk-test-DONOTECHO-123456'
  const r = parseKeyText(`9BAD ${secret}\nGOOD_ONE=\nlonely\nTWICE=1\nTWICE=2`)
  assert.deepEqual(r.entries.map((e) => [e.name, e.value]), [['TWICE', '2']])
  assert.equal(r.problems.length, 4)
  assert.ok(!JSON.stringify(r.problems).includes('DONOTECHO'))
  assert.ok(r.problems.some((p) => /more than once/.test(p.reason)))
  assert.ok(r.problems.every((p) => p.line > 0))
})

test('there is a ceiling on how many keys one paste can add', () => {
  const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => `KEY_${i}=v${i}`).join('\n')
  const r = parseKeyText(many)
  assert.equal(r.entries.length, MAX_ENTRIES)
  assert.ok(r.problems.some((p) => /only the first/.test(p.reason)))
  assert.deepEqual(parseKeyText(`BIG=${'x'.repeat(5000)}`).entries, [])
})

test('ordinary sentences are never taken for keys', () => {
  assert.deepEqual(parseKeyText('just some words here').entries, [])
  assert.deepEqual(parseKeyText('Hello world').entries, [])
  assert.match(parseKeyText('just some words').problems[0].reason, /name and a value/)
  assert.deepEqual(names('lower_case=allowed'), [['LOWER_CASE', 'allowed']], 'with = any case is fine')
})
