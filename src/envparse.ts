import { ENV_NAME, classify } from './formats'
import { NAME_PATTERN } from './rules'

export const MAX_ENTRIES = 50
export const MAX_VALUE = 4096

export type PastedKey = { name: string; value: string; suggested?: string }
export type Problem = { line: number; reason: string }

const strip = (value: string) => (value.length >= 2 && /^(['"]).*\1$/s.test(value) ? value.slice(1, -1) : value)

/**
 * Reads keys out of pasted text: `NAME value`, `NAME=value`, `NAME: value`, `export NAME=value`, a whole `.env` block, or a lone key
 * whose shape tells us what it is. Problems say which line and why, and never repeat any of the text.
 */
export function parseKeyText(text: string): { entries: PastedKey[]; problems: Problem[] } {
  const byName = new Map<string, PastedKey>()
  const problems: Problem[] = []
  const lines = text.split(/\r?\n/)
  lines.forEach((raw, index) => {
    const line = index + 1
    let l = raw.trim()
    if (!l || l.startsWith('#')) return
    l = l.replace(/^export\s+/, '')

    let name: string
    let value: string
    if (!/\s/.test(l) && !/^[A-Za-z_][\w.-]*\s*[=:]/.test(l)) {
      // A lone token: only usable when its shape says which key it is.
      const f = classify(l)
      const guess = f.state === 'valid' && f.id ? ENV_NAME[f.id] : undefined
      if (!guess) return void problems.push({ line, reason: 'a lone value needs a name in front of it' })
      name = guess
      value = l
    } else {
      // With = or : any name is fine. Separated only by a space, the name must be ALL CAPS, so ordinary sentences are never taken for keys.
      const m = /^([A-Za-z_][\w.-]*)\s*[=:]\s*(.*)$/.exec(l) ?? /^([A-Z][A-Z0-9_.-]*)\s+(.+)$/.exec(l)
      if (!m) return void problems.push({ line, reason: 'could not find a name and a value' })
      name = m[1]
      value = strip(m[2].trim())
    }
    name = name.toUpperCase().replace(/[.\s-]+/g, '_')
    if (!NAME_PATTERN.test(name)) return void problems.push({ line, reason: 'the name is not a valid variable name (letters, digits and underscores, starting with a letter)' })
    if (!value) return void problems.push({ line, reason: 'the value is empty' })
    if (value.length > MAX_VALUE) return void problems.push({ line, reason: 'the value is too long' })
    if (byName.has(name)) problems.push({ line, reason: `${name} appears more than once; the later one is used` })
    const f = classify(value)
    const suggested = f.state === 'valid' && f.id && ENV_NAME[f.id] && ENV_NAME[f.id] !== name ? ENV_NAME[f.id] : undefined
    byName.set(name, { name, value, ...(suggested ? { suggested } : {}) })
  })
  let entries = [...byName.values()]
  if (entries.length > MAX_ENTRIES) {
    problems.push({ line: 0, reason: `only the first ${MAX_ENTRIES} keys are used` })
    entries = entries.slice(0, MAX_ENTRIES)
  }
  return { entries, problems }
}
