import { createServer, type Server, type Socket } from 'node:net'

/** Bound loopback listener address. */
export interface ListeningAddress {
  host: string
  port: number
}

/**
 * Own one loopback TCP listener and hand raw accepted sockets to the transport.
 *
 * Framing, authentication and peer selection are intentionally outside
 * this class so the server lifecycle stays independent from peer state.
 */
export class LoopbackListener {
  private server: Server | undefined
  private addressValue: ListeningAddress | undefined

  /**
   * @param onSocket - receives each accepted socket until the listener closes.
   * @param onError - receives sanitized listener errors after activation.
   */
  constructor(
    private readonly onSocket: (socket: Socket) => void,
    private readonly onError: (error: Error) => void,
  ) {}

  /** Bound address, or undefined before start and after close. */
  get address(): ListeningAddress | undefined {
    return this.addressValue === undefined ? undefined : { ...this.addressValue }
  }

  /**
   * Bind the loopback port. A bind failure rejects activation.
   * @param host - literal loopback host.
   * @param port - TCP port, or 0 for an ephemeral test port.
   * @returns the actual bound address.
   */
  async start(host: string, port: number): Promise<ListeningAddress> {
    if (this.server !== undefined) throw new Error('loopback listener is already started')
    const server = createServer({ allowHalfOpen: false }, socket => this.onSocket(socket))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen({ host, port })
    }).catch((error: unknown) => {
      this.server = undefined
      throw error
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      await this.close()
      throw new Error('loopback listener did not report a TCP address')
    }
    this.addressValue = { host: address.address, port: address.port }
    server.on('error', error => this.onError(error))
    return { ...this.addressValue }
  }

  /** Stop accepting sockets and wait for the listener handle to close. */
  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.addressValue = undefined
    if (server === undefined) return
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve()
        return
      }
      server.close(() => resolve())
    })
  }
}
