import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { FORMATS, classify, describeFormat, findKeys, viewOf } from './formats'

const A = (n: number) => 'A'.repeat(n)
const a = (n: number) => 'a'.repeat(n)
const hex = (n: number) => '0123456789abcdef'.repeat(8).slice(0, n)
const digits = (n: number) => '1234567890123456'.slice(0, n)

// One synthetic key per format, built from the documented shape. Never a real key.
const SAMPLES: Record<string, string> = {
  'anthropic-admin': `sk-ant-admin01-${A(93)}AA`,
  'anthropic-api': `sk-ant-api03-${A(93)}AA`,
  'anthropic-usr': `sk-ant-usr-${A(95)}`,
  'openai-admin': `sk-admin-${A(60)}`,
  'openai-project': `sk-proj-${A(80)}`,
  'openai-legacy': `sk-${A(20)}T3BlbkFJ${A(20)}`,
  openrouter: `sk-or-v1-${hex(64)}`,
  xai: `xai-${A(80)}`,
  groq: `gsk_${A(52)}`,
  perplexity: `pplx-${A(48)}`,
  huggingface: `hf_${a(34)}`,
  'huggingface-org': `api_org_${a(34)}`,
  'github-pat': `ghp_${A(36)}`,
  'github-oauth': `gho_${A(36)}`,
  'github-app': `ghs_${A(36)}`,
  'github-refresh': `ghr_${A(36)}`,
  'github-fine-grained': `github_pat_${A(82)}`,
  'gitlab-pat': `glpat-${A(20)}`,
  'aws-access-key-id': `AKIA${A(16)}`,
  'google-api': `AIza${A(35)}`,
  stripe: `sk_live_${A(24)}`,
  'slack-bot': `xoxb-${digits(12)}-${digits(12)}${a(24)}`,
  'slack-user': `xoxp-${digits(12)}-${digits(12)}-${digits(12)}-${a(32)}`,
  'slack-app': `xapp-1-${A(11)}-${digits(13)}-${a(40)}`,
  npm: `npm_${a(36)}`,
  sendgrid: `SG.${A(22)}.${A(43)}`,
  twilio: `SK${hex(32)}`,
  digitalocean: `dop_v1_${hex(64)}`,
  linear: `lin_api_${A(40)}`,
  shopify: `shpat_${hex(32)}`,
  notion: `ntn_${digits(11)}${A(35)}`,
  pypi: `pypi-AgEIcHlwaS5vcmc${A(60)}`,
  postman: `PMAK-${hex(24)}-${hex(34)}`,
  heroku: `HRKU-AA${A(58)}`,
  planetscale: `pscale_tkn_${A(40)}`,
  'sentry-user': `sntryu_${hex(64)}`,
  databricks: `dapi${hex(32)}`,
  'google-oauth-secret': `GOCSPX-${A(28)}`
}

test('every format has a synthetic sample, and each sample is recognized as exactly itself', () => {
  assert.deepEqual(Object.keys(SAMPLES).sort(), FORMATS.map((f) => f.id).sort())
  for (const f of FORMATS) {
    const matches = FORMATS.filter((g) => g.pattern.test(SAMPLES[f.id])).map((g) => g.id)
    assert.ok(matches.includes(f.id), `${f.id} does not match its own sample`)
    assert.deepEqual(classify(SAMPLES[f.id]), { state: 'valid', id: matches[0] }, `${f.id}`)
  }
})

test('a key cut short is flagged, not blessed', () => {
  for (const f of FORMATS.filter((x) => x.prefix && x.strength === 'structure' && !['pypi', 'planetscale', 'stripe', 'slack-bot', 'slack-app', 'github-app', 'digitalocean', 'shopify', 'slack-user'].includes(x.id))) {
    const cut = SAMPLES[f.id].slice(0, -3)
    const r = classify(cut)
    assert.equal(r.state, 'suspect', `${f.id} cut short should be suspect, got ${r.state}`)
  }
})

test('the owner’s real Admin key length (110) is the documented Admin shape', () => {
  assert.equal(SAMPLES['anthropic-admin'].length, 110)
  const v = viewOf(classify(SAMPLES['anthropic-admin']))
  assert.equal(v.admin, true)
  assert.match(v.tooltip, /cannot call the Messages API/)
})

test('unknown keys and plain words are unknown, never suspect', () => {
  for (const value of ['totally-random-value', 'sk-test-VALUE-123', 'hunter2', '']) assert.equal(classify(value).state, 'unknown', value)
  assert.match(viewOf(classify('hunter2')).tooltip, /not recognized/)
})

test('tooltips say it is a shape check and never repeat any of the key', () => {
  const v = viewOf(classify(SAMPLES['openai-project']))
  assert.match(v.tooltip, /Shape check only; not tested with OpenAI/)
  assert.match(v.tooltip, /Length not verified/)
  for (const f of FORMATS) {
    const sample = viewOf({ state: 'valid', id: f.id }).tooltip
    assert.ok(sample.split('\n').every((line) => line.length <= 62), `${f.id}: every tooltip line is short`)
  }
  const secret = `sk-ant-api03-${'Z9'.repeat(46)}AA`
  assert.ok(!viewOf(classify(secret)).tooltip.includes('Z9'))
  assert.ok(!describeFormat(secret).includes('Z9'))
  assert.match(describeFormat(`sk-ant-api03-${A(10)}`), /may be cut off or mistyped/)
})

test('findKeys reads the name written beside a key, in each common way', () => {
  const key = `sk-ant-api03-${A(93)}AA`
  assert.equal(findKeys(`MY_KEY=${key}`)[0].name, 'MY_KEY')
  assert.equal(findKeys(`export MY_KEY="${key}"`)[0].name, 'MY_KEY')
  assert.equal(findKeys(`MY_KEY: ${key}`)[0].name, 'MY_KEY')
  assert.equal(findKeys(`MY_KEY ${key}`)[0].name, 'MY_KEY')
  assert.equal(findKeys(`use ${key} please`)[0].name, undefined, 'a lowercase word before it is not a name')
  assert.equal(findKeys(`my_key=${key}`)[0].name, 'MY_KEY')
  assert.equal(findKeys(`${key}`)[0].value, key)
})
