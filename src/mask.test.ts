import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { createMasker, variantsOf } from '../bin/lib.mjs'
import { parseDialog } from './prompt'

function run(values: Record<string, string>, chunks: string[]) {
  const m = createMasker(values)
  return chunks.map((c) => m.push(c)).join('') + m.flush()
}

test('a value is masked wherever the chunks split it', () => {
  const secret = 'sk-test-ABCDEFGH12345678'
  const text = `before ${secret} after ${secret}\n`
  for (let cut = 1; cut < text.length; cut++) {
    const out = run({ KEY: secret }, [text.slice(0, cut), text.slice(cut)])
    assert.equal(out, 'before [hidden:KEY] after [hidden:KEY]\n', `cut at ${cut}`)
  }
})

test('output without secrets passes through unchanged', () => {
  assert.equal(run({ KEY: 'abcd1234' }, ['hello ', 'world\n']), 'hello world\n')
  assert.equal(run({}, ['x']), 'x')
})

test('dialog output parsing', () => {
  assert.equal(parseDialog('button returned:Save, text returned:abc123, gave up:false\n'), 'abc123')
  assert.equal(parseDialog('button returned:Save, text returned:, gave up:true\n'), null)
  assert.equal(parseDialog('garbage'), null)
})

test('hardened masking covers encodings at every base64 alignment', () => {
  const secret = 'sk-test-ENDTOEND-987654321'
  const forms = variantsOf(secret)
  for (let prefix = 0; prefix < 6; prefix++) {
    for (let suffix = 0; suffix < 6; suffix++) {
      const wrapped = Buffer.from('x'.repeat(prefix) + secret + 'y'.repeat(suffix)).toString('base64')
      assert.ok(forms.some((f) => wrapped.includes(f)), `base64 with prefix ${prefix} suffix ${suffix}`)
    }
  }
  const m = createMasker({ KEY: secret }, { harden: true })
  const out = m.push(`${Buffer.from(secret).toString('hex')} ${[...secret].reverse().join('')} ${encodeURIComponent(secret)}\n`) + m.flush()
  assert.equal(out, '[hidden:KEY] [hidden:KEY] [hidden:KEY]\n')
})

test('off means exact matches only', () => {
  const m = createMasker({ KEY: 'abcd1234' }, { harden: false })
  assert.equal(m.push('4321dcba abcd1234\n') + m.flush(), '4321dcba [hidden:KEY]\n')
})

test('a base64 copy is hidden whole, whatever length the value is and whatever surrounds it', () => {
  const mask = (value: string, stream: string) => { const m = createMasker({ K: value }, { harden: true }); return m.push(stream) + m.flush() }
  for (let length = 8; length <= 16; length++) {
    const value = Array.from({ length }, (_, i) => 'aZ3kQ9xW'[i % 8]).join('') + 'q'.repeat(0)
    for (const [label, stream] of [['alone', value], ['newline after', `${value}\n`], ['one byte before', `x${value}`], ['two bytes before and a newline', `ab${value}\n`]] as const) {
      const out = mask(value, Buffer.from(stream).toString('base64'))
      // The characters that encode only the bytes before the value are the program's own text and stay; nothing that carries the value does.
      assert.match(out, label.startsWith('two bytes') ? /^[A-Za-z0-9+/]?\[hidden:K\]$/ : /^\[hidden:K\]$/, `${label}, length ${length}: ${out}`)
    }
  }
  assert.equal(mask('some-long-value-123', 'token: c29tZS1sb25nLXZhbHVlLTEyMw== and more text'), 'token: [hidden:K] and more text', 'the text around it is left alone')
})

test('a value is hidden however its base64 copy, or the value itself, is split between chunks', () => {
  const secret = 'some-long-value-123'
  const stream = `token: ${Buffer.from(`${secret}\n`).toString('base64')} then ${secret} and ${Buffer.from(`x${secret}`).toString('base64')} end`
  const whole = (() => { const m = createMasker({ K: secret }, { harden: true }); return m.push(stream) + m.flush() })()
  assert.ok(!whole.includes(secret) && !/c29tZS1sb25n|U29tZS|b21lLWxvbmc/.test(whole), whole)
  for (let at = 1; at < stream.length; at++) {
    const m = createMasker({ K: secret }, { harden: true })
    const out = m.push(stream.slice(0, at)) + m.push(stream.slice(at)) + m.flush()
    assert.equal(out, whole, `split at ${at}`)
  }
  for (let at = 1; at < stream.length; at += 7) {
    const m = createMasker({ K: secret }, { harden: true })
    const out = [...stream.matchAll(/[\s\S]{1,5}/g)].map((c) => m.push(c[0])).join('') + m.flush()
    assert.equal(out, whole, 'five-character chunks')
    break
  }
})

test('a value made of one repeated character cannot make the masker hold the stream or slow down', () => {
  const m = createMasker({ K: 'aaaaaaaa' }, { harden: true })
  const started = Date.now()
  let emitted = 0
  let heldWhileRunning = 0
  for (let i = 0; i < 200; i++) {
    emitted += m.push('a'.repeat(1_000)).length
    if (i > 5) heldWhileRunning = Math.max(heldWhileRunning, 1_000 * (i + 1) - emitted)
  }
  emitted += m.flush().length
  assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`)
  assert.ok(heldWhileRunning < 2_000, `the masker was holding ${heldWhileRunning} characters`)
  assert.ok(emitted > 0)
})
