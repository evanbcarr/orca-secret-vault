/** Fuzzy matching for the key search. Plain functions with no imports, so the panel can use them. */

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

function inOrder(query: string, text: string): boolean {
  let at = 0
  for (const ch of text) if (ch === query[at] && ++at === query.length) return true
  return query.length === 0
}

/** Whether two words are within `max` edits, counting a swap of two neighbouring letters as one. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false
  let before: number[] = []
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], before[j - 2] + 1)
    }
    if (Math.min(...next) > max && Math.min(...row) > max) return false
    before = row
    row = next
  }
  return row[b.length] <= max
}

/**
 * How well `query` matches `name` (and an optional second text, such as a format label): 3 a name that contains it, 2 a label
 * that contains it, 1 its letters in order or a close misspelling of a word in the name, 0 no match.
 */
export function matchScore(query: string, name: string, label = ''): number {
  const q = squash(query)
  if (!q) return 3
  const n = squash(name)
  if (n.includes(q)) return 3
  if (squash(label).includes(q)) return 2
  if (q.length >= 2 && inOrder(q, n)) return 1
  if (q.length >= 4) {
    const max = q.length >= 7 ? 2 : 1
    const words = [...name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean), ...label.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)]
    if (words.some((w) => w.length >= 3 && within(q, w, max)) || within(q, n, max)) return 1
  }
  return 0
}
