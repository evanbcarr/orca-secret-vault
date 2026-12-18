import type { HttpAuth, VaultDeps, WebResponse } from './vault'

export const MAX_BODY_OUT = 200 * 1024
export const MAX_BODY_IN = 1024 * 1024
export const MAX_REDIRECTS = 3
export const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/
/** Headers an agent may not set itself: the vault sets credentials, and the others change where or as whom a request goes. */
const FORBIDDEN = new Set(['authorization', 'proxy-authorization', 'cookie', 'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade'])
/** The only response headers handed back. Anything else (cookies above all) stays here. */
export const SHOWN_HEADERS = ['content-type', 'content-length', 'location', 'retry-after', 'x-request-id', 'request-id']

function privateHost(host: string): boolean {
  // A trailing dot names the same host ("localhost."), so it is dropped before looking.
  const h = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (h.includes(':')) return h === '::1' || h === '::' || /^fe[89ab]/.test(h) || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('::ffff:')
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
  }
  // A bare number such as 2130706433 is a way of writing 127.0.0.1.
  return /^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)
}

/** A request may go to a public https site, with no credentials in the address. Returns the parsed address or why not. */
export function checkTarget(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, error: 'That is not a full web address (https://host/path).' }
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'Only https addresses are allowed, so the key is never sent in the clear.' }
  if (url.username || url.password) return { ok: false, error: 'Do not put credentials in the address; the vault adds them.' }
  if (privateHost(url.hostname)) return { ok: false, error: 'Addresses on this computer or a private network are not allowed.' }
  return { ok: true, url }
}

export function checkAuth(auth: HttpAuth | undefined): { ok: true; auth: HttpAuth } | { ok: false; error: string } {
  if (!auth || auth.type === 'bearer') return { ok: true, auth: { type: 'bearer' } }
  if (auth.type === 'header') {
    if (typeof auth.header !== 'string' || !TOKEN.test(auth.header) || FORBIDDEN.has(auth.header.toLowerCase())) return { ok: false, error: 'auth.header must be a plain header name such as x-api-key.' }
    return { ok: true, auth }
  }
  if (auth.type === 'basic') {
    if (typeof auth.username !== 'string' || auth.username.includes(':') || auth.username.length > 200) return { ok: false, error: 'auth.username must be a name without a colon.' }
    return { ok: true, auth }
  }
  return { ok: false, error: 'auth.type must be bearer, header or basic.' }
}

export function checkHeaders(headers: unknown, auth: HttpAuth): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const out: Record<string, string> = {}
  if (headers === undefined || headers === null) return { ok: true, headers: out }
  if (typeof headers !== 'object' || Array.isArray(headers)) return { ok: false, error: 'headers must be an object of names and values.' }
  const own = auth.type === 'header' ? auth.header.toLowerCase() : ''
  for (const [name, value] of Object.entries(headers)) {
    if (!TOKEN.test(name) || typeof value !== 'string' || /[\r\n]/.test(value) || value.length > 4000) return { ok: false, error: `The header ${name.slice(0, 40)} is not valid.` }
    if (FORBIDDEN.has(name.toLowerCase()) || name.toLowerCase() === own) return { ok: false, error: `The header ${name.slice(0, 40)} is set by the vault or not allowed.` }
    out[name] = value
  }
  return { ok: true, headers: out }
}

export function credentialHeaders(auth: HttpAuth, value: string): Record<string, string> {
  if (auth.type === 'header') return { [auth.header]: value }
  if (auth.type === 'basic') return { Authorization: `Basic ${Buffer.from(`${auth.username}:${value}`).toString('base64')}` }
  return { Authorization: `Bearer ${value}` }
}

/** The body as text, at most `limit` bytes. */
export async function readBody(res: WebResponse, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: '', truncated: false }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      if (size + value.length > limit) {
        chunks.push(value.slice(0, limit - size))
        truncated = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      size += value.length
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated }
}

/** The platform client, adapted to the small shape the vault reads. */
export const fetchWithBody: NonNullable<VaultDeps['fetch']> = async (url, init) => {
  const res = await fetch(url, init)
  return { status: res.status, statusText: res.statusText, headers: res.headers, body: res.body }
}
