/** Literal key shapes. Matching is by prefix and length, never by meaning. */
const SECRET_SHAPES: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /sk-(?:proj-)?[A-Za-z0-9_-]{32,}/,
  /xai-[A-Za-z0-9]{30,}/,
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{40,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/,
  /xox[abprs]-[A-Za-z0-9-]{20,}/,
  /gsk_[A-Za-z0-9]{40,}/,
  /hf_[A-Za-z]{30,}/,
  /npm_[a-z0-9]{30,}/,
  /pplx-[A-Za-z0-9]{40,}/
]

export function hasSecretLiteral(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text))
}

/** Text safe to show in a popup or log: any literal key shape is replaced. */
export function redactSecretLiterals(text: string): string {
  return SECRET_SHAPES.reduce((out, shape) => out.replace(new RegExp(shape.source, 'g'), '[key]'), text)
}

const HOW =
  'Use the Secret Vault: run `~/.orca-secret/bin/orca-secret request NAME` to have the user enter it privately, ' +
  'then `~/.orca-secret/bin/orca-secret run --only NAME -- <command>`.'

function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((v) => stringsIn(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => stringsIn(v, out))
  return out
}

const READS_DOTENV = /(?:^|[\s/"'=])\.env(?:\.[\w.-]+)?(?=$|[\s"'|;&<>)])/
const DUMPS_ENV = /(?:^|[;&|(]\s*|\bxargs\s+)(?:printenv|env|export\s+-p|set)\s*(?:$|[;&|)>])/m
const STORE_ACCESS =
  /\.orca-secret\/(?!bin\/orca-secret(?:-mcp)?(?:\.mjs)?\b)|security\s+(?:-q\s+)?find-(?:generic|internet)-password|secrets\.json/
const READS_VAR = /\$\{?[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\}?/

const OWN_SAVE_TOOL = /^mcp__secret-vault__save_secret$/

/** Returns a reason when the call must be refused, else undefined. Never repeats the matched text. */
export function checkToolCall(tool: string, input: unknown): string | undefined {
  const texts = stringsIn(input)
  const joined = texts.join('\n')

  // The vault's own save tool carries a key on purpose: it shows the person a dialog before anything is stored. Only that exact name is exempt:
  // Claude Code is the agent whose tool calls this hook can refuse, and a look-alike name from another server must not get the same pass.
  if (!OWN_SAVE_TOOL.test(tool) && hasSecretLiteral(joined)) {
    return `That call contains what looks like a literal API key. Keys must not be written into commands, files or chat. ${HOW}`
  }
  if (STORE_ACCESS.test(joined)) {
    return `Reading the Secret Vault store or the macOS keychain directly is not allowed. ${HOW}`
  }
  if (tool === 'Bash') {
    if (READS_DOTENV.test(joined)) {
      return `Reading .env files is not allowed because they hold secrets. ${HOW}`
    }
    if (DUMPS_ENV.test(joined)) {
      return `Printing environment variables is not allowed because they can hold secrets. ${HOW}`
    }
    if (/\becho\b|\bprintf\b|\bcat\b/.test(joined) && READS_VAR.test(joined)) {
      return `Printing a key variable is not allowed. ${HOW}`
    }
  }
  if ((tool === 'Read' || tool === 'Grep' || tool === 'Glob' || tool === 'Edit' || tool === 'Write') && READS_DOTENV.test(joined)) {
    return `Opening .env files is not allowed because they hold secrets. ${HOW}`
  }
  return undefined
}
