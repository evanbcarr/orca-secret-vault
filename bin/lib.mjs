import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

export const SOCKET = process.env.ORCA_SECRET_SOCKET || join(homedir(), '.orca-secret', 'sock')

/** One request, one response, over the plugin's user-only socket. */
export function call(request, { timeoutMs = 330_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(SOCKET)
    let data = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('Secret Vault did not answer in time.'))
    }, timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify({ cwd: process.cwd(), terminal: process.env.ORCA_TERMINAL_HANDLE ?? process.env.ORCA_AGENT_SESSION_ID, ...request })}\n`))
    socket.on('data', (chunk) => (data += chunk))
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(
        error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
          ? new Error('Secret Vault is not running. Ask the user to enable the Secret Vault plugin in Orca.')
          : error
      )
    })
    socket.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(data))
      } catch {
        reject(new Error('Secret Vault sent an unreadable answer.'))
      }
    })
  })
}

/** The base64 forms of a value as they can appear inside a stream: the value may start at any byte offset, so there are three. */
function base64Forms(value) {
  const forms = new Set()
  const bytes = Buffer.from(value, 'utf8')
  for (let k = 0; k < 3; k++) {
    const whole = Buffer.concat([Buffer.alloc(k, 0x41), bytes])
    let b64 = whole.toString('base64').replace(/=+$/, '')
    b64 = b64.slice(Math.ceil((8 * k) / 6))
    // The last group's final character also carries bits of whatever follows the value, so it is not part of the exact form.
    if (whole.length % 3 !== 0) b64 = b64.slice(0, -1)
    forms.add(b64)
    forms.add(b64.replace(/\+/g, '-').replace(/\//g, '_'))
  }
  return [...forms].filter((f) => f.length >= 4)
}

/** Every form an agent could print a value in after a trivial transform. Each is masked as the same name. */
export function variantsOf(value) {
  const forms = new Set([value, [...value].reverse().join('')])
  const bytes = Buffer.from(value, 'utf8')
  for (const f of base64Forms(value)) forms.add(f)
  const hex = bytes.toString('hex')
  forms.add(hex)
  forms.add(hex.toUpperCase())
  forms.add(encodeURIComponent(value))
  forms.add(JSON.stringify(value).slice(1, -1))
  for (const sep of [' ', ',', '\n', '-', ':']) forms.add([...value].join(sep))
  return [...forms].filter((f) => f.length >= 4)
}

const B64_EDGE = '[A-Za-z0-9+/_-]{0,2}'
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Replaces secret values in a stream, including ones split across chunks. */
export function createMasker(values, { harden = false } = {}) {
  const entries = Object.entries(values)
    .flatMap(([name, v]) => (harden ? variantsOf(v) : v.length >= 4 ? [v] : []).map((form) => [name, form]))
    .sort((a, b) => b[1].length - a[1].length)
  // A base64 form is only exact in its middle: the characters beside it carry a few bits of the value too, so up to two on each side
  // go with it. These patterns run first, on the longest forms first.
  const edges = harden
    ? Object.entries(values).flatMap(([name, v]) => base64Forms(v).map((form) => [name, new RegExp(`${B64_EDGE}${escapeRegex(form)}${B64_EDGE}={0,2}`, 'g'), form.length]))
    : []
  edges.sort((a, b) => b[2] - a[2])
  // The longest thing one match can cover: a form, plus up to two characters before it and two after it and two of padding.
  const hold = entries.reduce((max, [, v]) => Math.max(max, v.length), 1) + 8
  let pending = ''
  const scrub = (text) => {
    const out = edges.reduce((acc, [name, pattern]) => acc.replace(pattern, `[hidden:${name}]`), text)
    return entries.reduce((acc, [name, v]) => acc.split(v).join(`[hidden:${name}]`), out)
  }
  /** Where each thing that would be hidden starts and ends in the raw text. */
  const ranges = (text) => {
    const found = []
    for (const [, pattern] of edges) {
      pattern.lastIndex = 0
      for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
        found.push([m.index, m.index + m[0].length])
        if (m[0].length === 0) pattern.lastIndex++
      }
    }
    for (const [, v] of entries) for (let at = text.indexOf(v); at >= 0; at = text.indexOf(v, at + 1)) found.push([at, at + v.length])
    return found
  }
  return {
    push(chunk) {
      pending += chunk
      if (pending.length <= hold) return ''
      // Raw text is held, and the cut is moved back so that it never falls inside something that is about to be hidden. Hiding happens only on
      // text that can no longer grow a longer match.
      let cut = pending.length - hold
      // The cut moves back to the start of the earliest match it would split, once. Matches that overlap each other (a value made of one
      // repeated character, say) could otherwise keep pushing it back until the whole stream was held, so the move is bounded by the
      // longest match, and the held text stays small whatever the value looks like.
      let earliest = cut
      for (const [start, end] of ranges(pending)) if (start < cut && cut < end && start < earliest) earliest = start
      cut = earliest
      const out = scrub(pending.slice(0, cut))
      pending = pending.slice(cut)
      return out
    },
    flush() {
      const out = scrub(pending)
      pending = ''
      return out
    }
  }
}

/** Runs `argv` (or `sh -c command`) with the secrets in its environment only. Output is masked. */
export function runMasked({ argv, shell, values, onOut, onErr, timeoutMs, harden, env: baseEnv, cwd }) {
  return new Promise((resolve) => {
    const env = { ...(baseEnv ?? process.env), ...values }
    const child = shell
      ? spawn('/bin/sh', ['-c', shell], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(argv[0], argv.slice(1), { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = createMasker(values, { harden })
    const err = createMasker(values, { harden })
    child.stdout.setEncoding('utf8').on('data', (c) => onOut(out.push(c)))
    child.stderr.setEncoding('utf8').on('data', (c) => onErr(err.push(c)))
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGTERM'), timeoutMs) : undefined
    child.on('error', (error) => {
      clearTimeout(timer)
      onErr(`${error.message}\n`)
      resolve(127)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      onOut(out.flush())
      onErr(err.flush())
      resolve(code ?? (signal ? 128 : 1))
    })
  })
}
