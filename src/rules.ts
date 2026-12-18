// Pure helpers shared with the panel, which runs in a browser frame: no Node imports here.

/** Matches an executable, then each remaining argument against a pattern where `*` is any text. A final `...` allows any further arguments. */
export type Rule = { executable: string; args: string[] }
export type Approval = 'off' | 'every' | 'session' | 'hour'

/** One rule per line: the executable, then argument patterns. A trailing `...` allows any more arguments. */
export function parseRules(text: string): Rule[] | null {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return null
  return lines.map((line) => {
    const [executable, ...args] = line.split(/\s+/)
    return { executable, args }
  })
}

export function formatRules(rules: Rule[] | null | undefined): string {
  return (rules ?? []).map((r) => [r.executable, ...r.args].join(' ')).join('\n')
}

/** A key's name as an environment variable. Shared by the vault and the paste parser. */
export const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
