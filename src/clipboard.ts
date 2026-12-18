import { execFile, spawn } from 'node:child_process'

/** The macOS pasteboard, through its own command line tools. Reads text only. */
export const clipboard = {
  read: () =>
    new Promise<string>((resolve, reject) =>
      execFile('pbpaste', [], { timeout: 3000, maxBuffer: 256 * 1024, encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
    ),
  /** Puts text on the pasteboard: a key's name, or its value when the user has chosen that for the panel's copy button. */
  write: (text: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('pbcopy')
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`pbcopy exited with ${code}`))))
      child.stdin.end(text)
    }),
  /** Leaves the pasteboard empty, so a key does not stay there for the next app to read. */
  clear: () =>
    new Promise<void>((resolve) => {
      const child = spawn('pbcopy')
      child.on('error', () => resolve())
      child.on('close', () => resolve())
      child.stdin.end('')
    })
}
