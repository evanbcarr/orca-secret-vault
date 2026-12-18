import { existsSync, statSync } from 'node:fs'
import type { Server } from 'node:net'
import { listen, type Request, type Response } from './vault'

/**
 * Keeps the vault's socket available. Two things go wrong with a unix socket when a plugin reloads: the old worker closing its
 * server deletes the path, which by then belongs to the new worker; and anything else that removes the file leaves a worker that
 * says it is running with nobody able to reach it. So a worker only closes a socket that is still its own, and checks now and then
 * that the file is there, listening again when it is not.
 */
export function createService(socketPath: string, handle: (req: Request) => Promise<Response>, log: (message: string) => void) {
  let server: Server | undefined
  let inode: number | undefined

  const ownsPath = () => {
    try {
      return statSync(socketPath).ino === inode
    } catch {
      return false
    }
  }

  async function start(): Promise<void> {
    server = await listen(socketPath, handle, log)
    inode = statSync(socketPath).ino
  }

  /** Listens again if the socket file has gone. Returns whether it had to. */
  async function repair(): Promise<boolean> {
    if (existsSync(socketPath) && ownsPath()) return false
    const old = server
    server = undefined
    // The old server's path is gone or taken, so closing it must not touch the path: just stop it accepting.
    old?.unref()
    await start()
    log('the socket was missing or replaced, so it was created again')
    return true
  }

  async function stop(): Promise<void> {
    const current = server
    server = undefined
    if (!current) return
    if (ownsPath()) await new Promise<void>((resolve) => current.close(() => resolve()))
    else current.unref() // the path belongs to a newer worker: closing would delete its socket
  }

  return { start, repair, stop, get listening() { return Boolean(server?.listening) } }
}
