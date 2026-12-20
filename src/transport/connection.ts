import type { Socket } from 'node:net'
import { createNonce, createProof, isUsableToken, verifyProof } from '../auth/proof.js'
import { PROTOCOL_VERSION } from '../protocol/types.js'
import type { CollaborationEnvelope, MessageAck } from '../protocol/types.js'
import { isPlainObject, isSafeIdentifier } from '../shared/validation.js'
import { FrameCodecError, FrameDecoder, encodeFrame } from './frame-codec.js'
import {
  ackFrame,
  messageFrame,
  pingFrame,
  pongFrame,
  type InboundAppFrame,
  type OutboundAppFrame,
} from './frames.js'

/** Connection role in the mutual-authentication handshake. */
export type ConnectionRole = 'initiator' | 'acceptor'

/** Timing bounds used by one connection. */
export interface ConnectionTiming {
  handshakeTimeoutMs: number
  heartbeatIntervalMs: number
  idleTimeoutMs: number
  maxFrameBytes: number
}

/** Safe failure metadata for a failed connection. */
export interface ConnectionFailure {
  code: string
  message: string
  peerNodeId?: string
}

/** Failure thrown by `ready` when a connection cannot authenticate. */
export class ConnectionError extends Error {
  override readonly name = 'ConnectionError'

  /**
   * @param failure - stable failure details.
   */
  constructor(readonly failure: ConnectionFailure) {
    super(failure.message)
  }
}

/** Reason a connection stopped. */
export type ConnectionCloseReason =
  | 'closed'
  | 'handshake-failed'
  | 'idle-timeout'
  | 'io-error'
  | 'peer-closed'
  | 'local-close'
  | 'protocol-error'

/** Closed-connection state returned to the owning transport manager. */
export interface ConnectionClose {
  reason: ConnectionCloseReason
  failure?: ConnectionFailure
}

/** Resolve the shared token for a remote node. */
export type TokenResolver = (peerNodeId: string) => Promise<string | undefined>

/** Callback for authenticated application frames. */
export type AppFrameHandler = (connection: PeerConnection, frame: InboundAppFrame) => void

/** Options accepted by one socket connection. */
export interface ConnectionOptions {
  socket: Socket
  role: ConnectionRole
  localNodeId: string
  /** Required for an initiator: the remote node it expects to reach. */
  expectedPeerNodeId?: string
  timing: ConnectionTiming
  resolveToken: TokenResolver
  onAppFrame: AppFrameHandler
}

interface Deferred<Value> {
  promise: Promise<Value>
  resolve: (value: Value) => void
  reject: (reason: unknown) => void
}

function deferred<Value>(): Deferred<Value> {
  let resolve!: (value: Value) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<Value>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type ConnectionState =
  | 'initiating'
  | 'awaiting-challenge'
  | 'awaiting-hello'
  | 'authenticating'
  | 'awaiting-ready'
  | 'authenticated'

const HELLO_KEYS = ['v', 'frame', 'nodeId', 'nonce', 'proof'] as const
const CHALLENGE_KEYS = ['v', 'frame', 'nodeId', 'nonce', 'proof'] as const
const READY_KEYS = ['v', 'frame', 'proof'] as const

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function validNonce(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 16 && value.length <= 256
}

/**
 * One authenticated, framed TCP connection.
 *
 * The class owns only the socket, handshake, heartbeat, and framing. Message
 * authorization and delivery belong to the collaboration runtime above it.
 */
export class PeerConnection {
  private readonly socket: Socket
  private readonly role: ConnectionRole
  private readonly localNodeId: string
  private readonly expectedPeerNodeId: string | undefined
  private readonly timing: ConnectionTiming
  private readonly resolveToken: TokenResolver
  private readonly onAppFrame: AppFrameHandler
  private readonly decoder: FrameDecoder
  private readonly readyDeferred = deferred<string>()
  private readonly closedDeferred = deferred<ConnectionClose>()
  private state: ConnectionState
  private closedFlag = false
  private peerNodeIdValue: string | undefined
  private token: string | undefined
  private clientNonce: string | undefined
  private serverNonce: string | undefined
  private failure: ConnectionFailure | undefined
  private closeReason: ConnectionCloseReason = 'closed'
  private handshakeTimer: NodeJS.Timeout | undefined
  private heartbeatTimer: NodeJS.Timeout | undefined
  private lastReceivedAt = Date.now()
  private writeChain: Promise<void> = Promise.resolve()
  private deferredPayloads: Buffer[] = []
  private deferredFlushScheduled = false
  private readySettled = false
  private closedDeferredSettled = false

  /** Resolves with the authenticated peer node id, or rejects with ConnectionError. */
  readonly ready: Promise<string>
  /** Resolves after the socket has closed. */
  readonly closed: Promise<ConnectionClose>

  /**
   * @param options - socket and authentication settings.
   */
  constructor(options: ConnectionOptions) {
    this.socket = options.socket
    this.role = options.role
    this.localNodeId = options.localNodeId
    this.expectedPeerNodeId = options.expectedPeerNodeId
    this.timing = options.timing
    this.resolveToken = options.resolveToken
    this.onAppFrame = options.onAppFrame
    this.decoder = new FrameDecoder(options.timing.maxFrameBytes)
    this.state = options.role === 'initiator' ? 'initiating' : 'awaiting-hello'
    this.peerNodeIdValue = options.role === 'initiator' ? options.expectedPeerNodeId : undefined

    this.ready = this.readyDeferred.promise
    this.closed = this.closedDeferred.promise
    // Consumers may observe only `closed`; avoid an unhandled rejection while keeping `ready` awaitable.
    void this.ready.catch(() => {})

    this.socket.setNoDelay(true)
    this.socket.on('data', this.onData)
    this.socket.on('error', this.onSocketError)
    this.socket.on('end', this.onSocketEnd)
    this.socket.on('close', this.onSocketClose)

    this.handshakeTimer = setTimeout(() => {
      this.terminate('handshake-failed', 'HANDSHAKE_TIMEOUT', 'authentication did not complete in time')
    }, this.timing.handshakeTimeoutMs)
    this.handshakeTimer.unref()

    if (this.role === 'initiator') void this.initiate()
  }

  /** Remote node identity known from configuration or the hello frame. */
  get peerNodeId(): string | undefined {
    return this.peerNodeIdValue
  }

  /** Whether the connection completed mutual authentication. */
  get authenticated(): boolean {
    return this.state === 'authenticated' && !this.closedFlag
  }

  /** Whether this socket was dialed locally rather than accepted by the listener. */
  get isInitiator(): boolean {
    return this.role === 'initiator'
  }

  /**
   * Node id that initiated this TCP connection. For an acceptor this is known
   * only after the peer hello has been received and authenticated.
   */
  get initiatorNodeId(): string | undefined {
    return this.role === 'initiator' ? this.localNodeId : this.peerNodeIdValue
  }

  /**
   * Send one validated collaboration envelope.
   * @param envelope - authorized envelope produced by the plugin runtime.
   * @returns after the frame is handed to the kernel write queue.
   */
  sendMessage(envelope: CollaborationEnvelope): Promise<void> {
    return this.sendAuthenticatedFrame(messageFrame(envelope))
  }

  /**
   * Send one protocol acknowledgement.
   * @param ack - acknowledgement produced by the receiving runtime.
   * @returns after the frame is handed to the kernel write queue.
   */
  sendAck(ack: MessageAck): Promise<void> {
    return this.sendAuthenticatedFrame(ackFrame(ack))
  }

  /**
   * Close the connection and release its timers.
   * @param reason - local close reason.
   */
  close(reason: ConnectionCloseReason = 'local-close'): void {
    this.terminate(reason)
  }

  private async initiate(): Promise<void> {
    const expected = this.expectedPeerNodeId
    if (expected === undefined) {
      this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'initiator has no expected peer')
      return
    }
    try {
      const token = await this.resolveToken(expected)
      if (this.closedFlag) return
      if (!isUsableToken(token)) {
        this.terminate('handshake-failed', 'TOKEN_UNAVAILABLE', 'peer token is unavailable or too short')
        return
      }
      this.token = token
      this.clientNonce = createNonce()
      const proof = createProof(token, 'hello', {
        clientNodeId: this.localNodeId,
        serverNodeId: expected,
        clientNonce: this.clientNonce,
      })
      this.state = 'awaiting-challenge'
      void this.sendFrame({
        v: PROTOCOL_VERSION,
        frame: 'hello',
        nodeId: this.localNodeId,
        nonce: this.clientNonce,
        proof,
      }).catch(() => {
        this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'could not send hello')
      })
    } catch {
      this.terminate('handshake-failed', 'TOKEN_UNAVAILABLE', 'peer token is unavailable')
    }
  }

  private async acceptHello(frame: Record<string, unknown>): Promise<void> {
    if (this.role !== 'acceptor' || this.state !== 'awaiting-hello') {
      this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unexpected hello frame')
      return
    }
    this.state = 'authenticating'
    if (!hasOnlyKeys(frame, HELLO_KEYS) || !isSafeIdentifier(frame.nodeId) || !validNonce(frame.nonce)) {
      this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'invalid hello frame')
      return
    }
    this.peerNodeIdValue = frame.nodeId
    try {
      const token = await this.resolveToken(frame.nodeId)
      if (this.closedFlag) return
      if (!isUsableToken(token)) {
        this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed')
        return
      }
      const fields = {
        clientNodeId: frame.nodeId,
        serverNodeId: this.localNodeId,
        clientNonce: frame.nonce,
      }
      if (!verifyProof(token, 'hello', fields, frame.proof)) {
        this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed')
        return
      }
      this.token = token
      this.clientNonce = frame.nonce
      this.serverNonce = createNonce()
      const proof = createProof(token, 'challenge', { ...fields, serverNonce: this.serverNonce })
      this.state = 'awaiting-ready'
      void this.sendFrame({
        v: PROTOCOL_VERSION,
        frame: 'challenge',
        nodeId: this.localNodeId,
        nonce: this.serverNonce,
        proof,
      }).catch(() => {
        this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'could not send challenge')
      })
    } catch {
      this.terminate('handshake-failed', 'TOKEN_UNAVAILABLE', 'peer token is unavailable')
    }
  }

  private handleChallenge(frame: Record<string, unknown>): void {
    if (
      this.role !== 'initiator'
      || this.state !== 'awaiting-challenge'
      || this.token === undefined
      || this.clientNonce === undefined
      || this.expectedPeerNodeId === undefined
    ) {
      this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unexpected challenge frame')
      return
    }
    if (
      !hasOnlyKeys(frame, CHALLENGE_KEYS)
      || frame.nodeId !== this.expectedPeerNodeId
      || !validNonce(frame.nonce)
    ) {
      this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed')
      return
    }
    const fields = {
      clientNodeId: this.localNodeId,
      serverNodeId: this.expectedPeerNodeId,
      clientNonce: this.clientNonce,
      serverNonce: frame.nonce,
    }
    if (!verifyProof(this.token, 'challenge', fields, frame.proof)) {
      this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed')
      return
    }
    this.serverNonce = frame.nonce
    const proof = createProof(this.token, 'ready', fields)
    this.token = undefined
    const ready = this.sendFrame({ v: PROTOCOL_VERSION, frame: 'ready', proof })
    this.finishAuthentication()
    void ready.catch(() => {
      this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'could not send ready')
    })
  }

  private handleReady(frame: Record<string, unknown>): void {
    if (
      this.role !== 'acceptor'
      || this.state !== 'awaiting-ready'
      || this.token === undefined
      || this.clientNonce === undefined
      || this.serverNonce === undefined
      || this.peerNodeIdValue === undefined
    ) {
      this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unexpected ready frame')
      return
    }
    if (!hasOnlyKeys(frame, READY_KEYS)) {
      this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed')
      return
    }
    const fields = {
      clientNodeId: this.peerNodeIdValue,
      serverNodeId: this.localNodeId,
      clientNonce: this.clientNonce,
      serverNonce: this.serverNonce,
    }
    if (!verifyProof(this.token, 'ready', fields, frame.proof)) {
      this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed')
      return
    }
    this.token = undefined
    this.finishAuthentication()
  }

  private finishAuthentication(): void {
    if (this.closedFlag || this.readySettled) return
    if (this.peerNodeIdValue === undefined) {
      this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'peer identity is unavailable')
      return
    }
    this.state = 'authenticated'
    this.clearHandshakeTimer()
    this.readySettled = true
    this.lastReceivedAt = Date.now()
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.timing.heartbeatIntervalMs)
    this.heartbeatTimer.unref()
    this.readyDeferred.resolve(this.peerNodeIdValue)
  }

  private heartbeat(): void {
    if (this.closedFlag) return
    if (Date.now() - this.lastReceivedAt > this.timing.idleTimeoutMs) {
      this.terminate('idle-timeout', 'IDLE_TIMEOUT', 'connection heartbeat timed out')
      return
    }
    void this.sendFrame(pingFrame()).catch(() => {
      this.terminate('io-error', 'CONNECTION_ERROR', 'connection write failed')
    })
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.closedFlag) return
    this.lastReceivedAt = Date.now()
    const wasAuthenticated = this.state === 'authenticated'
    let payloads: Buffer[]
    try {
      payloads = this.decoder.push(chunk)
    } catch (error) {
      this.terminate(
        'protocol-error',
        error instanceof FrameCodecError ? error.code : 'FRAME_INVALID',
        'invalid framed message',
      )
      return
    }
    for (let index = 0; index < payloads.length; index += 1) {
      const payload = payloads[index]
      if (payload === undefined) continue
      if (this.closedFlag) return
      try {
        this.handlePayload(payload)
      } catch {
        this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame could not be processed')
        return
      }
      if (!wasAuthenticated && this.state === 'authenticated' && index + 1 < payloads.length) {
        // Let the owning transport install (or reject) this newly authenticated
        // connection before any pipelined application frame is dispatched.
        this.deferredPayloads.push(...payloads.slice(index + 1))
        this.scheduleDeferredFlush()
        return
      }
    }
  }

  private scheduleDeferredFlush(): void {
    if (this.deferredFlushScheduled) return
    this.deferredFlushScheduled = true
    queueMicrotask(() => {
      this.deferredFlushScheduled = false
      while (this.deferredPayloads.length > 0) {
        const payload = this.deferredPayloads.shift()
        if (payload === undefined) continue
        if (this.closedFlag) {
          this.deferredPayloads.length = 0
          return
        }
        try {
          this.handlePayload(payload)
        } catch {
          this.deferredPayloads.length = 0
          this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame could not be processed')
          return
        }
      }
    })
  }

  private handlePayload(payload: Buffer): void {
    let frame: unknown
    try {
      frame = JSON.parse(payload.toString('utf8'))
    } catch {
      this.terminate('protocol-error', 'INVALID_JSON', 'invalid JSON frame')
      return
    }
    if (!isPlainObject(frame)) {
      this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame must be an object')
      return
    }
    if (frame.v !== PROTOCOL_VERSION) {
      this.terminate('handshake-failed', 'UNSUPPORTED_PROTOCOL', 'unsupported collaboration protocol version')
      return
    }
    switch (this.state) {
      case 'awaiting-hello':
        if (frame.frame !== 'hello') {
          this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'expected hello frame')
          return
        }
        void this.acceptHello(frame).catch(() => {
          this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'handshake failed')
        })
        return
      case 'awaiting-challenge':
        if (frame.frame !== 'challenge') {
          this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'expected challenge frame')
          return
        }
        this.handleChallenge(frame)
        return
      case 'awaiting-ready':
        if (frame.frame !== 'ready') {
          this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'expected ready frame')
          return
        }
        this.handleReady(frame)
        return
      case 'authenticating':
      case 'initiating':
        this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame arrived before handshake completion')
        return
      case 'authenticated':
        this.handleAuthenticatedFrame(frame)
        return
    }
  }

  private handleAuthenticatedFrame(frame: Record<string, unknown>): void {
    switch (frame.frame) {
      case 'message':
        if (!hasOnlyKeys(frame, ['v', 'frame', 'envelope'])) {
          this.terminate('protocol-error', 'PROTOCOL_ERROR', 'message frame has unexpected fields')
          return
        }
        this.onAppFrame(this, { v: PROTOCOL_VERSION, frame: 'message', envelope: frame.envelope })
        return
      case 'ack':
        if (!hasOnlyKeys(frame, ['v', 'frame', 'ack'])) {
          this.terminate('protocol-error', 'PROTOCOL_ERROR', 'ack frame has unexpected fields')
          return
        }
        this.onAppFrame(this, { v: PROTOCOL_VERSION, frame: 'ack', ack: frame.ack })
        return
      case 'ping':
        if (!hasOnlyKeys(frame, ['v', 'frame'])) {
          this.terminate('protocol-error', 'PROTOCOL_ERROR', 'ping frame has unexpected fields')
          return
        }
        void this.sendFrame(pongFrame()).catch(() => {
          this.terminate('io-error', 'CONNECTION_ERROR', 'connection write failed')
        })
        return
      case 'pong':
        if (!hasOnlyKeys(frame, ['v', 'frame'])) {
          this.terminate('protocol-error', 'PROTOCOL_ERROR', 'pong frame has unexpected fields')
        }
        return
      default:
        this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unknown frame type')
    }
  }

  private sendAuthenticatedFrame(frame: OutboundAppFrame): Promise<void> {
    if (!this.authenticated) {
      return Promise.reject(new Error('connection is not authenticated'))
    }
    return this.sendFrame(frame)
  }

  private sendFrame(frame: unknown): Promise<void> {
    if (this.closedFlag) return Promise.reject(new Error('connection is closed'))
    const operation = this.writeChain.then(async () => {
      if (this.closedFlag) throw new Error('connection is closed')
      const buffer = encodeFrame(frame, this.timing.maxFrameBytes)
      await new Promise<void>((resolve, reject) => {
        if (this.socket.destroyed || !this.socket.writable) {
          reject(new Error('connection is not writable'))
          return
        }
        this.socket.write(buffer, (error) => {
          if (error !== null && error !== undefined) reject(error)
          else resolve()
        })
      })
    })
    this.writeChain = operation.catch(() => {})
    return operation
  }

  private readonly onSocketError = (): void => {
    this.terminate('io-error', 'CONNECTION_ERROR', 'connection failed')
  }

  private readonly onSocketEnd = (): void => {
    this.terminate('peer-closed')
  }

  private readonly onSocketClose = (): void => {
    this.closedFlag = true
    this.clearTimers()
    this.rejectReadyIfPending()
    if (!this.closedDeferredSettled) {
      this.closedDeferredSettled = true
      this.closedDeferred.resolve({
        reason: this.closeReason,
        ...(this.failure === undefined ? {} : { failure: this.failure }),
      })
    }
  }

  private terminate(reason: ConnectionCloseReason, code?: string, message?: string): void {
    if (this.closedFlag) return
    this.closedFlag = true
    this.closeReason = reason
    if (code !== undefined || message !== undefined) {
      this.failure = {
        code: code ?? 'CONNECTION_FAILED',
        message: message ?? 'connection failed',
        ...(this.peerNodeIdValue === undefined ? {} : { peerNodeId: this.peerNodeIdValue }),
      }
    }
    this.clearTimers()
    this.rejectReadyIfPending()
    if (!this.socket.destroyed) this.socket.destroy()
    else if (!this.closedDeferredSettled) {
      // A close event will normally follow; resolve defensively if it already happened.
      queueMicrotask(() => {
        if (!this.closedDeferredSettled) {
          this.closedDeferredSettled = true
          this.closedDeferred.resolve({
            reason: this.closeReason,
            ...(this.failure === undefined ? {} : { failure: this.failure }),
          })
        }
      })
    }
  }

  private clearTimers(): void {
    this.clearHandshakeTimer()
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== undefined) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = undefined
    }
  }

  private rejectReadyIfPending(): void {
    if (this.readySettled) return
    this.readySettled = true
    this.readyDeferred.reject(new ConnectionError(this.failure ?? {
      code: 'HANDSHAKE_FAILED',
      message: 'connection closed before authentication completed',
      ...(this.peerNodeIdValue === undefined ? {} : { peerNodeId: this.peerNodeIdValue }),
    }))
  }
}
