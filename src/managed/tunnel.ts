import { spawn, type ChildProcess } from 'node:child_process'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'
import { sanitizeMessage } from '../shared/validation.js'
import type { CollaborationLogger } from '../runtime/collaboration.js'

/** Loopback port mapping for one plugin-managed SSH child. */
export interface ManagedTunnelSpec {
  peerId: string
  host: string
  /** Local plugin listener forwarded to the peer through `-R`. */
  localListenerPort: number
  /** Local loopback dial target forwarded to the peer through `-L`. */
  localForwardPort: number
  /** Peer listener reached through `-L`. */
  remoteListenerPort: number
  /** Peer loopback dial target bound through `-R`. */
  remoteForwardPort: number
  /** Optional command override used by isolated tests. */
  command?: string
  /** Optional readiness budget. */
  readyTimeoutMs?: number
}

interface TunnelEntry {
  spec: ManagedTunnelSpec
  signature: string
  child?: ChildProcess
  stopped: boolean
  attempts: number
  restartTimer?: NodeJS.Timeout
  stableTimer?: NodeJS.Timeout
  lastError?: string
}

function signatureOf(spec: ManagedTunnelSpec): string {
  return JSON.stringify([
    spec.host, spec.localListenerPort, spec.localForwardPort,
    spec.remoteListenerPort, spec.remoteForwardPort, spec.command ?? 'ssh',
  ])
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function portAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    let done = false
    const finish = (value: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => finish(false), 200)
    timer.unref()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Supervises plugin-owned SSH forwarding children. It restores only the
 * encrypted loopback forwarding path; application connections still dial on
 * demand when the user's Agent sends or explicitly retries a message.
 */
export class ManagedTunnelManager {
  private readonly entries = new Map<string, TunnelEntry>()
  private stopped = false

  /**
   * @param logger - plugin logger; never receives credentials.
   */
  constructor(private readonly logger: CollaborationLogger) {}

  /**
   * Ensure one supervised tunnel for a peer and wait until its local forward
   * accepts connections. Repeated calls for the same mapping join the running
   * child.
   * @param spec - loopback mappings and SSH host.
   */
  async ensure(spec: ManagedTunnelSpec): Promise<void> {
    if (this.stopped) throw new Error('collaboration tunnels are stopped')
    const signature = signatureOf(spec)
    let entry = this.entries.get(spec.peerId)
    if (entry !== undefined && entry.signature !== signature) {
      await this.stopEntry(spec.peerId, entry)
      entry = undefined
    }
    if (entry === undefined) {
      entry = { spec, signature, stopped: false, attempts: 0 }
      this.entries.set(spec.peerId, entry)
    }
    if (entry.child === undefined && entry.restartTimer === undefined) this.spawnChild(entry)
    await this.waitReady(entry)
  }

  /** Stop one peer tunnel and wait for the child to close. */
  async stopPeer(peerId: string): Promise<void> {
    const entry = this.entries.get(peerId)
    if (entry !== undefined) await this.stopEntry(peerId, entry)
  }

  /** Stop supervision and every child process, clearing all timers. */
  async stop(): Promise<void> {
    this.stopped = true
    await Promise.all([...this.entries.keys()].map(peerId => this.stopPeer(peerId)))
  }

  private spawnChild(entry: TunnelEntry): void {
    if (entry.stopped || this.stopped) return
    delete entry.restartTimer
    const { spec } = entry
    const args = [
      '-N', '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=12',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-L', `127.0.0.1:${spec.localForwardPort}:127.0.0.1:${spec.remoteListenerPort}`,
      '-R', `127.0.0.1:${spec.remoteForwardPort}:127.0.0.1:${spec.localListenerPort}`,
      spec.host,
    ]
    let child: ChildProcess
    try {
      const guard = fileURLToPath(new URL('./ssh-guard.js', import.meta.url))
      // Keep the real OpenSSH command line out of the guard's argv so process
      // diagnostics still see exactly one tunnel command per peer.
      const encoded = Buffer.from(JSON.stringify(args), 'utf8').toString('base64')
      child = spawn(process.execPath, [guard, spec.command ?? 'ssh', encoded], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
    } catch {
      entry.lastError = 'could not start the SSH forwarding process'
      this.scheduleRestart(entry)
      return
    }
    entry.child = child
    child.stderr?.on('data', (chunk: Buffer) => {
      if (entry.child !== child) return
      const text = sanitizeMessage(chunk.toString('utf8'), 300)
      if (text.length > 0) entry.lastError = text
    })
    child.once('error', (error) => {
      if (entry.child === child) entry.lastError = sanitizeMessage(error.message, 300)
    })
    child.once('close', (code, signal) => {
      if (entry.child === child) entry.child = undefined
      if (entry.stopped || this.stopped) return
      const detail = entry.lastError === undefined ? '' : `: ${entry.lastError}`
      this.logger.warn(
        `dsh-cooperation: managed tunnel for peer "${spec.peerId}" exited `
        + `(code ${String(code)}, signal ${String(signal)})${detail}; retrying`,
      )
      this.scheduleRestart(entry)
    })
    if (entry.stableTimer !== undefined) clearTimeout(entry.stableTimer)
    entry.stableTimer = setTimeout(() => {
      entry.stableTimer = undefined
      if (entry.stopped || entry.child === undefined) return
      entry.attempts = 0
      delete entry.lastError
    }, 10_000)
    entry.stableTimer.unref()
  }

  private scheduleRestart(entry: TunnelEntry): void {
    if (entry.stopped || this.stopped || entry.restartTimer !== undefined) return
    if (entry.stableTimer !== undefined) {
      clearTimeout(entry.stableTimer)
      entry.stableTimer = undefined
    }
    entry.attempts += 1
    const wait = Math.min(500 * 2 ** (entry.attempts - 1), 10_000)
    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = undefined
      if (entry.stopped || this.stopped) return
      this.spawnChild(entry)
    }, wait)
    entry.restartTimer.unref()
  }

  private async waitReady(entry: TunnelEntry): Promise<void> {
    const timeout = entry.spec.readyTimeoutMs ?? 6000
    const deadline = Date.now() + timeout
    while (Date.now() <= deadline) {
      if (entry.stopped) throw new Error('collaboration tunnel was stopped')
      if (entry.child !== undefined && await portAccepts(entry.spec.localForwardPort)) return
      if (entry.child === undefined && entry.attempts > 0 && entry.restartTimer !== undefined) {
        throw new Error(entry.lastError ?? `SSH tunnel to "${entry.spec.host}" could not start`)
      }
      await delay(50)
    }
    throw new Error(entry.lastError ?? `SSH tunnel to "${entry.spec.host}" did not become ready in time`)
  }

  private async stopEntry(peerId: string, entry: TunnelEntry): Promise<void> {
    entry.stopped = true
    if (entry.restartTimer !== undefined) clearTimeout(entry.restartTimer)
    if (entry.stableTimer !== undefined) clearTimeout(entry.stableTimer)
    entry.restartTimer = undefined
    entry.stableTimer = undefined
    const child = entry.child
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>((resolve) => {
        child.once('close', () => resolve())
      })
      child.kill('SIGTERM')
      // Leave enough time for the guard to reap its SSH child after its own
      // SIGTERM-to-SIGKILL grace period before escalating against the guard.
      await Promise.race([closed, delay(3000)])
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await Promise.race([closed, delay(1000)])
      }
    }
    try { child?.disconnect() } catch { /* already disconnected */ }
    entry.child = undefined
    if (this.entries.get(peerId) === entry) this.entries.delete(peerId)
  }
}
