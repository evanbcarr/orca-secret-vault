import { runMasked } from '../bin/lib.mjs'
import type { RunOptions } from './vault'

const MAX_OUTPUT = 1024 * 1024

/** Runs the command in this worker, so a raw key never crosses the socket. Output comes back masked and capped. */
export async function runCommand(options: RunOptions): Promise<{ code: number; output: string }> {
  let output = ''
  let truncated = false
  const take = (text: string) => {
    if (truncated || !text) return
    if (output.length + text.length > MAX_OUTPUT) {
      output += text.slice(0, MAX_OUTPUT - output.length)
      truncated = true
    } else {
      output += text
    }
  }
  const code = await runMasked({
    argv: options.argv,
    shell: options.shell,
    values: options.values,
    env: options.env,
    cwd: options.cwd,
    harden: options.harden,
    timeoutMs: options.timeoutMs,
    onOut: take,
    onErr: take
  })
  return { code, output: truncated ? `${output}\n[output truncated at 1 MB]\n` : output }
}
