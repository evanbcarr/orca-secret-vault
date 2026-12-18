import { strict as assert } from 'node:assert'
import { test } from 'orca/testing'
import { matchScore } from './search'

test('a name that contains the text ranks first, then the format label, then looser matches', () => {
  assert.equal(matchScore('openai', 'OPENAI_API_KEY', 'OpenAI API key'), 3)
  assert.equal(matchScore('open ai', 'OPENAI_API_KEY'), 3, 'spaces and underscores do not matter')
  assert.equal(matchScore('anthropic', 'DIFF_NAME', 'Anthropic API key'), 2)
  assert.equal(matchScore('oaik', 'OPENAI_API_KEY'), 1, 'letters in order')
  assert.equal(matchScore('opnai', 'OPENAI_API_KEY'), 1, 'a missing letter')
  assert.equal(matchScore('stirpe', 'STRIPE_SECRET'), 1, 'two neighbouring letters swapped')
  assert.equal(matchScore('strpe', 'STRIPE_SECRET'), 1)
  assert.equal(matchScore('githbu', 'GITHUB_TOKEN'), 1, 'a swapped pair in a longer word')
  assert.equal(matchScore('strxxe', 'STRIPE_SECRET'), 0, 'two wrong letters in a six-letter word is too far')
  assert.equal(matchScore('', 'ANYTHING'), 3)
})

test('unrelated text does not match', () => {
  for (const q of ['zebra', 'xq', 'database']) assert.equal(matchScore(q, 'OPENAI_API_KEY', 'OpenAI API key'), 0, q)
  assert.equal(matchScore('a', 'OPENAI_API_KEY'), 3, 'one letter is plain contains')
  assert.equal(matchScore('z', 'OPENAI_API_KEY'), 0)
})
