export const SOCKET: string
export function call(request: object, options?: { timeoutMs?: number }): Promise<{ ok: boolean; [k: string]: unknown }>
export function variantsOf(value: string): string[]
export function createMasker(values: Record<string, string>, options?: { harden?: boolean }): { push(chunk: string): string; flush(): string }
export function runMasked(options: {
  argv?: string[]
  shell?: string
  values: Record<string, string>
  onOut(text: string): void
  onErr(text: string): void
  timeoutMs?: number
  harden?: boolean
  env?: Record<string, string | undefined>
  cwd?: string
}): Promise<number>
