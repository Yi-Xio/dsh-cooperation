import { randomUUID } from 'node:crypto'
import type { ResolvedLinkConfig, RuntimeConfig } from '../config.js'
import { acceptedAck, failureAck, validateAck, validateEnvelope } from '../protocol/validate.js'
import { envelopeFingerprint } from '../protocol/fingerprint.js'
import {
  type CollaborationEnvelope,
  type DeliveryReceipt,
  type MessageAck,
  type SendResult,
} from '../protocol/types.js'
import type { SessionGateway } from '../session/gateway.js'
import type { StateRepository } from '../state/store.js'
import {
  messageKey,
  type OutboxRecord,
} from '../state/types.js'
import { isPlainObject, isSafeIdentifier, sanitizeMessage } from '../shared/validation.js'
import {
  type CollaborationTransport,
  type PeerStatus,
  type TransportHandlers,
  type TransportStatus,
} from '../transport/manager.js'
import { CollaborationError } from './errors.js'

/** Narrow logger contract. */
export interface CollaborationLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

/** Factory that wires the runtime callbacks into a transport manager. */
export type TransportFactory = (handlers: TransportHandlers) => CollaborationTransport

/** Options for {@link CollaborationRuntime}. */
export interface CollaborationRuntimeOptions {
  config: RuntimeConfig
  repository: StateRepository
  gateway: SessionGateway
  transportFactory: TransportFactory
  logger: CollaborationLogger
  /** Clock injection for tests. */
  now?: () => Date
  /** Message-id injection for deterministic tests. */
  newMessageId?: () => string
}

/** Input accepted by the send path. */
export interface SendInput {
  linkId: string
  senderSessionId: string
  message: string
  signal: AbortSignal
  /**
   * Optional plugin-owned stable identity for an idempotent orchestration
   * step. Existing records are never duplicated; unknown records follow the
   * same explicit retry path as {@link RetryInput}.
   */
  messageId?: string
}

/** Input accepted by the retry path. */
export interface RetryInput {
  linkId: string
  messageId: string
  senderSessionId: string
  signal: AbortSignal
}

/** Counts for one link's message states. */
export interface LinkCounts {
  outbox: {
    accepted: number
    sending: number
    unknown: number
    rejected: number
  }
  inbox: {
    delivered: number
    delivering: number
    unknown: number
  }
}

/** Diagnostic view of one configured Session link. */
export interface LinkStatus {
  id: string
  localNodeId: string
  localSessionId: string
  remoteNodeId: string
  remoteSessionId: string
  allowResume: boolean
  peerConnected: boolean
  counts: LinkCounts
}

/** One outbound or inbound record that is not in a normal terminal state. */
export interface MessageIssue {
  direction: 'outbound' | 'inbound'
  linkId: string
  messageId: string
  state: string
  updatedAt: string
  retryable: boolean
  error?: {
    code: string
    message: string
  }
}

/** Bounded status document returned by the status tool. */
export interface CollaborationStatus {
  nodeId: string
  listening?: {
    host: string
    port: number
  }
  peers: PeerStatus[]
  links: LinkStatus[]
  issues: MessageIssue[]
}

interface PendingOutbound {
  record: OutboxRecord
  signal: AbortSignal
  timer: NodeJS.Timeout
  onAbort: () => void
  resolve: (result: SendResult) => void
}

interface InflightInbound {
  fingerprint: string
  promise: Promise<MessageAck>
}

const MAX_ISSUES = 20

function emptyCounts(): LinkCounts {
  return {
    outbox: { accepted: 0, sending: 0, unknown: 0, rejected: 0 },
    inbox: { delivered: 0, delivering: 0, unknown: 0 },
  }
}

function idsFromEnvelopeValue(value: unknown): { messageId: string; linkId: string } {
  if (!isPlainObject(value)) return { messageId: '', linkId: '' }
  return {
    messageId: isSafeIdentifier(value.messageId) ? value.messageId : '',
    linkId: isSafeIdentifier(value.linkId) ? value.linkId : '',
  }
}

function resultFromRecord(record: OutboxRecord): SendResult {
  const status = record.state === 'accepted' ? 'accepted' : record.state === 'rejected' ? 'rejected' : 'unknown'
  const result: SendResult = {
    status,
    linkId: record.linkId,
    messageId: record.messageId,
  }
  if (record.duplicate === true) result.duplicate = true
  if (record.receipt !== undefined) result.receipt = record.receipt
  if (record.error !== undefined) result.error = record.error
  if (result.status === 'rejected' && result.error === undefined) {
    result.error = { code: 'REJECTED', message: 'the peer rejected the message' }
  }
  if (result.status === 'unknown' && result.error === undefined) {
    result.error = { code: 'UNKNOWN', message: 'delivery outcome is unknown' }
  }
  return result
}

function applyAckToRecord(record: OutboxRecord, ack: MessageAck, timestamp: string): void {
  if (ack.status === 'accepted' || ack.status === 'duplicate') {
    // A valid receipt can arrive after a delayed rejection from an earlier
    // attempt of the same message id. Actual delivery is the authoritative
    // terminal outcome, so an accepted receipt also replaces that rejection.
    if (ack.receipt === undefined) return
    record.state = 'accepted'
    record.receipt = ack.receipt
    record.duplicate = ack.status === 'duplicate' || record.duplicate === true
    record.updatedAt = timestamp
    delete record.error
    return
  }
  if (ack.status === 'rejected') {
    if (record.state === 'accepted') return
    // Acknowledgements carry no attempt number. Once a message has been
    // retried, a rejection without a receipt may belong to an earlier attempt,
    // so it cannot safely become the terminal rejected state. Leave the retry
    // in flight; an accepted receipt can still win, otherwise the normal
    // timeout, abort, disconnect, or stop path settles it as unknown.
    if (record.attempts > 1) return
    record.state = 'rejected'
    record.error = {
      code: ack.code ?? 'PEER_REJECTED',
      message: sanitizeMessage(ack.message ?? 'the peer rejected the message'),
    }
    record.updatedAt = timestamp
    delete record.receipt
    delete record.duplicate
    return
  }
  if (record.state === 'accepted' || record.state === 'rejected') return
  record.state = 'unknown'
  record.error = {
    code: ack.code ?? 'UNKNOWN',
    message: sanitizeMessage(ack.message ?? 'the peer could not confirm delivery'),
  }
  record.updatedAt = timestamp
  delete record.receipt
  delete record.duplicate
}

/**
 * Coordinates authorized sends, durable receipts, retries, and inbound deduplication.
 *
 * The transport is business-agnostic: all sender and target identities are
 * derived from configured Session links and the authenticated peer. The model
 * supplies only a link reference, an arbitrary text body, and transport ids.
 */
export class CollaborationRuntime {
  private config: RuntimeConfig
  private readonly repository: StateRepository
  private readonly gateway: SessionGateway
  private readonly transportFactory: TransportFactory
  private readonly logger: CollaborationLogger
  private readonly now: () => Date
  private readonly newMessageId: () => string
  private readonly lifecycle = new AbortController()
  private readonly pendingOutbound = new Map<string, PendingOutbound>()
  private readonly unpersistedWithdrawals = new Set<string>()
  private readonly inflightInbound = new Map<string, InflightInbound>()
  private readonly rateBuckets = new Map<string, number[]>()
  private readonly background = new Set<Promise<void>>()
  private transport: CollaborationTransport | undefined
  private startPromise: Promise<void> | undefined
  private stopPromise: Promise<void> | undefined
  private started = false
  private stopping = false

  /** @param options - resolved configuration and injected capabilities. */
  constructor(options: CollaborationRuntimeOptions) {
    this.config = options.config
    this.repository = options.repository
    this.gateway = options.gateway
    this.transportFactory = options.transportFactory
    this.logger = options.logger
    this.now = options.now ?? (() => new Date())
    this.newMessageId = options.newMessageId ?? (() => randomUUID())
  }

  /** Start the configured transport. */
  async start(): Promise<void> {
    if (this.startPromise !== undefined) return this.startPromise
    this.startPromise = (async () => {
      if (this.stopping) throw new Error('collaboration runtime stopped before it started')
      this.transport = this.transportFactory({
        handleEnvelope: (peerNodeId, envelope) => this.handleEnvelope(peerNodeId, envelope),
        handleAck: (peerNodeId, ack) => {
          this.handleAck(peerNodeId, ack)
        },
        handlePeerDisconnected: (peerNodeId) => {
          this.handlePeerDisconnected(peerNodeId)
        },
      })
      await this.transport.start()
      this.started = true
    })()
    return this.startPromise
  }

  /**
   * Apply generic link/peer changes to the running runtime without stopping
   * unrelated peer connections. Rotated or removed peers lose their socket;
   * affected in-flight outbound records become unknown through the normal
   * disconnect callback. Listener, private state location, and transport
   * timing remain immutable while running.
   */
  updateConfig(next: RuntimeConfig, resetPeerIds: readonly string[] = []): void {
    if (!this.started || this.stopping || this.transport === undefined) {
      throw new CollaborationError('collaboration runtime is not running', 'NOT_RUNNING')
    }
    if (next.nodeId !== this.config.nodeId || next.stateDir !== this.config.stateDir) {
      throw new CollaborationError('runtime identity and state directory cannot change while running', 'CONFIG_CHANGED')
    }
    if (this.transport.updateConfig === undefined) {
      throw new CollaborationError('transport cannot apply incremental peer updates', 'TRANSPORT_UNAVAILABLE')
    }
    this.transport.updateConfig(next.transport, resetPeerIds)
    this.config = next
  }

  /** Stop transport, leave pending sends as unknown, and wait for tracked state updates. */
  async stop(): Promise<void> {
    if (this.stopPromise !== undefined) return this.stopPromise
    this.stopping = true
    this.lifecycle.abort()
    this.stopPromise = (async () => {
      await this.startPromise?.catch(() => {})
      try {
        await this.transport?.stop()
      } catch (error) {
        this.logger.error(`dsh-cooperation: transport cleanup failed: ${sanitizeMessage(
          error instanceof Error ? error.message : 'unknown error',
        )}`)
      }
      for (let round = 0; round < 5; round += 1) {
        const keys = [...this.pendingOutbound.keys()]
        if (keys.length > 0) {
          await Promise.all(keys.map(key => this.withdrawPending(
            key,
            'PLUGIN_STOPPED',
            'delivery outcome is unknown after the plugin stopped',
          )))
        }
        if (this.background.size === 0) break
        await Promise.allSettled([...this.background])
      }
      this.started = false
    })()
    return this.stopPromise
  }

  /**
   * Authorize and send arbitrary plain text to the remote endpoint of one link.
   * @param input - link id, calling Session, text body, and cancellation.
   * @returns a status distinguishing accepted, rejected, and unknown delivery.
   */
  async send(input: SendInput): Promise<SendResult> {
    this.assertRunning()
    if (input.signal.aborted) {
      throw new CollaborationError('send was cancelled before the peer could receive it', 'SEND_ABORTED')
    }
    const link = this.authorizeSender(input.linkId, input.senderSessionId)
    const messageId = input.messageId ?? this.newMessageId()
    if (input.messageId !== undefined) {
      const existing = this.repository.snapshot().outbox[messageKey(link.id, messageId)]
      if (existing !== undefined) {
        if (existing.state === 'accepted' || existing.state === 'rejected') return resultFromRecord(existing)
        return this.retry({
          linkId: input.linkId,
          messageId,
          senderSessionId: input.senderSessionId,
          signal: input.signal,
        })
      }
    }
    const envelope: CollaborationEnvelope = {
      v: 2,
      linkId: link.id,
      messageId,
      sender: {
        nodeId: this.config.nodeId,
        sessionId: link.local.sessionId,
      },
      target: {
        nodeId: link.remote.nodeId,
        sessionId: link.remote.sessionId,
      },
      content: input.message,
      sentAt: this.now().toISOString(),
    }
    const validated = validateEnvelope(envelope, this.config.maxMessageBytes)
    if (!validated.ok) {
      throw new CollaborationError(validated.message, validated.code)
    }
    await this.ensureConnection(link, input.signal)
    // A dial can wait while the configuration changes. Re-check the link and
    // authenticated peer after that wait so a removed or redirected link is
    // never persisted or transmitted using the captured pre-wait endpoint.
    const currentLink = this.authorizeSender(input.linkId, input.senderSessionId)
    if (!this.envelopeMatchesLink(validated.value, currentLink)) {
      throw new CollaborationError(
        'the configured link changed while establishing the connection; retry with the current link',
        'CONFIG_CHANGED',
      )
    }
    this.assertConnection(currentLink)

    const timestamp = this.now().toISOString()
    const key = messageKey(link.id, validated.value.messageId)
    const record: OutboxRecord = {
      messageId: validated.value.messageId,
      linkId: link.id,
      peerNodeId: link.remote.nodeId,
      state: 'sending',
      attempts: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      envelope: validated.value,
    }
    try {
      await this.repository.update((draft) => {
        if (draft.outbox[key] !== undefined) throw new Error('message id collision')
        draft.outbox[key] = record
      })
    } catch (error) {
      const raced = this.repository.snapshot().outbox[key]
      if (raced !== undefined) {
        // A concurrent stable-id caller won persistence while this call was
        // waiting. Resolve through the existing record instead of reporting a
        // spurious storage failure; a live first attempt remains in-flight.
        if (raced.state === 'accepted' || raced.state === 'rejected') return resultFromRecord(raced)
        return this.retry({
          linkId: input.linkId,
          messageId,
          senderSessionId: input.senderSessionId,
          signal: input.signal,
        })
      }
      throw new CollaborationError('could not persist the outbound message', 'STATE_UNAVAILABLE', { cause: error })
    }
    return this.transmit(record, input.signal)
  }

  /**
   * Retry an outbound message whose result is unknown, reusing the same id and envelope.
   * Accepted messages are returned without sending. Rejected messages require a new message.
   * @param input - link, original message id, and caller Session.
   * @returns the resulting delivery status.
   */
  async retry(input: RetryInput): Promise<SendResult> {
    this.assertRunning()
    if (input.signal.aborted) {
      throw new CollaborationError('retry was cancelled before transmission', 'SEND_ABORTED')
    }
    const link = this.authorizeSender(input.linkId, input.senderSessionId)
    const key = messageKey(link.id, input.messageId)
    const existing = this.repository.snapshot().outbox[key]
    if (existing === undefined) {
      throw new CollaborationError('no outbound message with that id exists for this link', 'NOT_RETRYABLE')
    }
    if (existing.state === 'accepted') return resultFromRecord(existing)
    if (existing.state === 'rejected') {
      throw new CollaborationError('the peer rejected this message; send a new message instead', 'NOT_RETRYABLE')
    }
    const withdrawnButUnpersisted = existing.state === 'sending' && this.unpersistedWithdrawals.has(key)
    if (this.pendingOutbound.has(key) || (existing.state === 'sending' && !withdrawnButUnpersisted)) {
      throw new CollaborationError('the message is already being transmitted', 'DELIVERY_IN_FLIGHT')
    }
    if (!this.envelopeMatchesLink(existing.envelope, link)) {
      throw new CollaborationError(
        'the configured link no longer matches the stored message; send a new message',
        'CONFIG_CHANGED',
      )
    }
    await this.ensureConnection(link, input.signal)
    const currentLink = this.authorizeSender(input.linkId, input.senderSessionId)
    if (!this.envelopeMatchesLink(existing.envelope, currentLink)) {
      throw new CollaborationError(
        'the configured link changed while establishing the connection; the stored message cannot be retried',
        'CONFIG_CHANGED',
      )
    }
    this.assertConnection(currentLink)
    const afterWait = this.repository.snapshot().outbox[key]
    if (afterWait === undefined) {
      throw new CollaborationError('no outbound message with that id exists for this link', 'NOT_RETRYABLE')
    }
    if (afterWait.state === 'accepted') return resultFromRecord(afterWait)
    if (afterWait.state === 'rejected') {
      throw new CollaborationError('the peer rejected this message; send a new message instead', 'NOT_RETRYABLE')
    }
    const stillRecoverable = afterWait.state === 'sending' && this.unpersistedWithdrawals.has(key)
    if (this.pendingOutbound.has(key)
      || (afterWait.state !== 'unknown' && !stillRecoverable)) {
      throw new CollaborationError('the message is already being transmitted', 'DELIVERY_IN_FLIGHT')
    }

    const timestamp = this.now().toISOString()
    let changed = false
    try {
      await this.repository.update((draft) => {
        const record = draft.outbox[key]
        if (record === undefined) return
        if (record.state !== 'unknown'
          && !(record.state === 'sending' && this.unpersistedWithdrawals.has(key))) return
        changed = true
        record.state = 'sending'
        record.attempts += 1
        record.updatedAt = timestamp
        delete record.error
        delete record.receipt
        delete record.duplicate
      })
    } catch (error) {
      throw new CollaborationError('could not persist the retry attempt', 'STATE_UNAVAILABLE', { cause: error })
    }
    const current = this.repository.snapshot().outbox[key]
    if (!changed) {
      if (current === undefined) {
        throw new CollaborationError('no outbound message with that id exists for this link', 'NOT_RETRYABLE')
      }
      if (current.state === 'accepted') return resultFromRecord(current)
      if (current.state === 'rejected') {
        throw new CollaborationError('the peer rejected this message; send a new message instead', 'NOT_RETRYABLE')
      }
      if (current.state === 'sending') {
        throw new CollaborationError('the message is already being transmitted', 'DELIVERY_IN_FLIGHT')
      }
      throw new CollaborationError('the stored message changed while preparing the retry', 'STATE_UNAVAILABLE')
    }
    this.unpersistedWithdrawals.delete(key)
    if (current === undefined) {
      throw new CollaborationError('outbound message disappeared from state', 'STATE_UNAVAILABLE')
    }
    return this.transmit(current, input.signal)
  }

  /**
   * Build a status view scoped to links involving the calling Session.
   * @param senderSessionId - calling ordinary Session id.
   * @returns bounded diagnostics with no message bodies or credentials.
   */
  statusFor(senderSessionId: string): CollaborationStatus {
    const links = this.config.links.filter(
      link => link.local.sessionId === senderSessionId,
    )
    if (links.length === 0) {
      throw new CollaborationError(
        'the calling Session is not the local endpoint of any configured link',
        'NOT_AUTHORIZED_SENDER',
      )
    }
    const linkIds = new Set(links.map(link => link.id))
    const remoteNodeIds = new Set(links.map(link => link.remote.nodeId))
    const transportStatus: TransportStatus = this.transport?.status() ?? { peers: [] }
    const state = this.repository.snapshot()
    const counts = new Map<string, LinkCounts>(links.map(link => [link.id, emptyCounts()]))
    const issues: MessageIssue[] = []

    for (const record of Object.values(state.outbox)) {
      if (!linkIds.has(record.linkId)) continue
      const count = counts.get(record.linkId)
      const key = messageKey(record.linkId, record.messageId)
      const unpersistedWithdrawal = record.state === 'sending' && this.unpersistedWithdrawals.has(key)
      const effectiveState = unpersistedWithdrawal ? 'unknown' : record.state
      if (count !== undefined) count.outbox[effectiveState] += 1
      if (effectiveState === 'sending' || effectiveState === 'unknown' || effectiveState === 'rejected') {
        issues.push({
          direction: 'outbound',
          linkId: record.linkId,
          messageId: record.messageId,
          state: effectiveState,
          updatedAt: record.updatedAt,
          retryable: effectiveState === 'unknown' && !this.stopping,
          ...(record.error !== undefined
            ? { error: record.error }
            : unpersistedWithdrawal
              ? { error: { code: 'UNKNOWN_NOT_PERSISTED', message: 'delivery is unknown but its state could not be persisted' } }
              : {}),
        })
      }
    }
    for (const record of Object.values(state.inbox)) {
      if (!linkIds.has(record.linkId)) continue
      const count = counts.get(record.linkId)
      if (count !== undefined) count.inbox[record.state] += 1
      if (record.state === 'delivering' || record.state === 'unknown') {
        issues.push({
          direction: 'inbound',
          linkId: record.linkId,
          messageId: record.messageId,
          state: record.state,
          updatedAt: record.updatedAt,
          retryable: false,
          ...(record.error === undefined ? {} : { error: record.error }),
        })
      }
    }
    issues.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    const peers = transportStatus.peers.filter(peer => remoteNodeIds.has(peer.peerId))

    return {
      nodeId: this.config.nodeId,
      ...(transportStatus.listening === undefined ? {} : { listening: transportStatus.listening }),
      peers,
      links: links.map(link => ({
        id: link.id,
        localNodeId: link.local.nodeId,
        localSessionId: link.local.sessionId,
        remoteNodeId: link.remote.nodeId,
        remoteSessionId: link.remote.sessionId,
        allowResume: link.allowResume,
        peerConnected: this.transport?.hasConnection(link.remote.nodeId) === true,
        counts: counts.get(link.id) ?? emptyCounts(),
      })),
      issues: issues.slice(0, MAX_ISSUES),
    }
  }

  /**
   * Validate and process one untrusted envelope from an authenticated peer.
   * @param peerNodeId - peer identity established by mutual authentication.
   * @param rawEnvelope - parsed message payload.
   * @returns acknowledgement to send to the peer.
   */
  async handleEnvelope(peerNodeId: string, rawEnvelope: unknown): Promise<MessageAck> {
    const ids = idsFromEnvelopeValue(rawEnvelope)
    if (this.stopping) return failureAck(ids, 'rejected', 'PLUGIN_STOPPING', 'plugin is stopping')
    const validated = validateEnvelope(rawEnvelope, this.config.maxMessageBytes)
    if (!validated.ok) return failureAck(ids, 'rejected', validated.code, validated.message)
    const envelope = validated.value
    const link = this.config.links.find(candidate => candidate.id === envelope.linkId)
    if (link === undefined) {
      return failureAck(ids, 'rejected', 'LINK_NOT_FOUND', 'link is not configured')
    }
    if (link.remote.nodeId !== peerNodeId) {
      return failureAck(ids, 'rejected', 'SOURCE_NOT_ALLOWED', 'message did not come from the configured peer')
    }
    if (
      envelope.sender.nodeId !== peerNodeId
      || envelope.sender.sessionId !== link.remote.sessionId
    ) {
      return failureAck(ids, 'rejected', 'IDENTITY_MISMATCH', 'sender identity does not match the authenticated peer')
    }
    if (
      envelope.target.nodeId !== this.config.nodeId
      || envelope.target.sessionId !== link.local.sessionId
    ) {
      return failureAck(ids, 'rejected', 'TARGET_MISMATCH', 'target identity does not match this link')
    }
    const fingerprint = envelopeFingerprint(envelope)
    const key = messageKey(link.id, envelope.messageId)
    const inflight = this.inflightInbound.get(key)
    if (inflight !== undefined) {
      if (inflight.fingerprint !== fingerprint) {
        return failureAck(ids, 'rejected', 'MESSAGE_ID_CONFLICT', 'the message id was reused with different content')
      }
      return inflight.promise
    }
    const promise = this.processInbound(link, envelope, peerNodeId, fingerprint, key)
      .catch((error: unknown) => {
        this.logger.error(
          `dsh-cooperation: inbound processing failed for ${link.id}/${envelope.messageId}: `
          + sanitizeMessage(error instanceof Error ? error.message : 'unknown error'),
        )
        return failureAck(ids, 'unknown', 'INTERNAL_ERROR', 'inbound processing failed')
      })
    this.inflightInbound.set(key, { fingerprint, promise })
    try {
      return await promise
    } finally {
      if (this.inflightInbound.get(key)?.promise === promise) this.inflightInbound.delete(key)
    }
  }

  /** Observe an acknowledgement from an authenticated peer. */
  handleAck(peerNodeId: string, rawAck: unknown): void {
    const parsed = validateAck(rawAck)
    if (!parsed.ok) {
      this.logger.warn(`dsh-cooperation: ignored invalid acknowledgement: ${sanitizeMessage(parsed.message)}`)
      return
    }
    const ack = parsed.value
    const key = messageKey(ack.linkId, ack.messageId)
    const record = this.repository.snapshot().outbox[key]
    if (record === undefined || record.peerNodeId !== peerNodeId) return
    if (ack.receipt !== undefined && ack.receipt.targetSessionId !== record.envelope.target.sessionId) {
      this.logger.warn('dsh-cooperation: ignored acknowledgement with a mismatched target receipt')
      return
    }
    this.trackTask(this.applyAck(key, peerNodeId, ack))
  }

  /** Mark pending sends for a lost connection as unknown. */
  handlePeerDisconnected(peerNodeId: string): void {
    const keys = [...this.pendingOutbound.entries()]
      .filter(([, pending]) => pending.record.peerNodeId === peerNodeId)
      .map(([key]) => key)
    if (keys.length === 0) return
    this.trackTask(Promise.all(keys.map(key => this.withdrawPending(
      key,
      'PEER_DISCONNECTED',
      'peer connection closed before the acknowledgement arrived',
    ))).then(() => {}))
  }

  private async processInbound(
    link: ResolvedLinkConfig,
    envelope: CollaborationEnvelope,
    peerNodeId: string,
    fingerprint: string,
    key: string,
  ): Promise<MessageAck> {
    const ids = { messageId: envelope.messageId, linkId: envelope.linkId }
    const existing = this.repository.snapshot().inbox[key]
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        return failureAck(ids, 'rejected', 'MESSAGE_ID_CONFLICT', 'the message id was reused with different content')
      }
      if (existing.state === 'delivered' && existing.receipt !== undefined) {
        return acceptedAck(envelope, existing.receipt, true)
      }
      return failureAck(
        ids,
        'unknown',
        'INBOUND_STATE_UNKNOWN',
        'the previous delivery outcome for this message id is unknown',
      )
    }
    // Only new deliveries consume the inbound allowance. A duplicate of an
    // already processed message is an idempotent lookup and must still return
    // its recorded outcome when the peer is recovering from a lost ACK.
    if (!this.allowRate(peerNodeId)) {
      return failureAck(ids, 'rejected', 'RATE_LIMITED', 'too many inbound messages; retry later')
    }

    const timestamp = this.now().toISOString()
    try {
      await this.repository.update((draft) => {
        if (draft.inbox[key] !== undefined) throw new Error('concurrent inbound record already exists')
        draft.inbox[key] = {
          messageId: envelope.messageId,
          linkId: envelope.linkId,
          peerNodeId,
          state: 'delivering',
          fingerprint,
          senderSessionId: envelope.sender.sessionId,
          receivedAt: timestamp,
          updatedAt: timestamp,
        }
      })
    } catch (error) {
      this.logger.error(`dsh-cooperation: could not stage inbound message: ${sanitizeMessage(
        error instanceof Error ? error.message : 'unknown error',
      )}`)
      return failureAck(ids, 'rejected', 'STATE_UNAVAILABLE', 'the receiving plugin could not store delivery state')
    }

    let outcome: Awaited<ReturnType<SessionGateway['deliver']>>
    try {
      outcome = await this.gateway.deliver({
        envelope,
        allowResume: link.allowResume,
        signal: this.lifecycle.signal,
      })
    } catch (error) {
      this.logger.error(`dsh-cooperation: target delivery failed unexpectedly: ${sanitizeMessage(
        error instanceof Error ? error.message : 'unknown error',
      )}`)
      outcome = {
        status: 'unknown',
        code: 'DELIVERY_UNKNOWN',
        message: 'target delivery outcome is unknown',
      }
    }

    const updatedAt = this.now().toISOString()
    if (outcome.status === 'delivered') {
      if (!isSafeIdentifier(outcome.deliveredMessageId)) {
        await this.markInboundUnknown(key, 'INVALID_DELIVERY_ID', 'target returned an invalid message id')
        return failureAck(ids, 'unknown', 'INVALID_DELIVERY_ID', 'target returned an invalid message id')
      }
      const receipt: DeliveryReceipt = {
        linkId: envelope.linkId,
        messageId: envelope.messageId,
        targetSessionId: envelope.target.sessionId,
        deliveredMessageId: outcome.deliveredMessageId,
      }
      let persisted = false
      try {
        await this.repository.update((draft) => {
          const record = draft.inbox[key]
          if (record === undefined || record.state !== 'delivering') return
          record.state = 'delivered'
          record.receipt = receipt
          record.updatedAt = updatedAt
          delete record.error
        })
        const stored = this.repository.snapshot().inbox[key]
        persisted = stored?.state === 'delivered' && stored.receipt !== undefined
      } catch (error) {
        this.logger.error(`dsh-cooperation: could not persist delivered receipt: ${sanitizeMessage(
          error instanceof Error ? error.message : 'unknown error',
        )}`)
      }
      if (!persisted) {
        // Delivery already happened, so refusing it or reporting accepted
        // without a durable receipt would both misstate the outcome.
        await this.markInboundUnknown(
          key,
          'RECEIPT_STORE_FAILED',
          'target accepted the message but its receipt could not be stored',
        )
        return failureAck(
          ids,
          'unknown',
          'RECEIPT_STORE_FAILED',
          'target accepted the message but its receipt could not be stored',
        )
      }
      return acceptedAck(envelope, receipt, false)
    }

    if (outcome.status === 'rejected') {
      // No inbox insertion occurred. Removing the marker permits a later retry with the same id.
      try {
        await this.repository.update((draft) => {
          const record = draft.inbox[key]
          if (record?.state === 'delivering') delete draft.inbox[key]
        })
      } catch (error) {
        this.logger.error(`dsh-cooperation: could not withdraw a rejected inbound marker: ${sanitizeMessage(
          error instanceof Error ? error.message : 'unknown error',
        )}`)
      }
      return failureAck(ids, 'rejected', outcome.code, outcome.message)
    }

    await this.markInboundUnknown(key, outcome.code, outcome.message)
    return failureAck(ids, 'unknown', outcome.code, outcome.message)
  }

  private async markInboundUnknown(key: string, code: string, message: string): Promise<void> {
    try {
      await this.repository.update((draft) => {
        const record = draft.inbox[key]
        if (record === undefined || record.state !== 'delivering') return
        record.state = 'unknown'
        record.error = { code, message: sanitizeMessage(message) }
        record.updatedAt = this.now().toISOString()
      })
    } catch (error) {
      this.logger.error(`dsh-cooperation: could not persist unknown inbound state: ${sanitizeMessage(
        error instanceof Error ? error.message : 'unknown error',
      )}`)
    }
  }

  private async applyAck(key: string, peerNodeId: string, ack: MessageAck): Promise<void> {
    try {
      await this.repository.update((draft) => {
        const record = draft.outbox[key]
        if (record === undefined || record.peerNodeId !== peerNodeId) return
        if (ack.receipt !== undefined && ack.receipt.targetSessionId !== record.envelope.target.sessionId) return
        applyAckToRecord(record, ack, this.now().toISOString())
      })
    } catch (error) {
      this.logger.error(`dsh-cooperation: could not persist acknowledgement: ${sanitizeMessage(
        error instanceof Error ? error.message : 'unknown error',
      )}`)
      return
    }
    const latest = this.repository.snapshot().outbox[key]
    // An ignored or ambiguous acknowledgement leaves the record in `sending`;
    // the pending call must stay alive for a later accepted receipt or the
    // normal timeout/disconnect/abort settlement.
    if (latest !== undefined && latest.state !== 'sending') {
      this.unpersistedWithdrawals.delete(key)
      this.resolvePending(key, resultFromRecord(latest))
    }
  }

  private transmit(record: OutboxRecord, signal: AbortSignal): Promise<SendResult> {
    const key = messageKey(record.linkId, record.messageId)
    const current = this.repository.snapshot().outbox[key]
    if (current === undefined) {
      return Promise.reject(new CollaborationError('outbound message is missing from state', 'STATE_UNAVAILABLE'))
    }
    if (current.state !== 'sending') return Promise.resolve(resultFromRecord(current))
    if (this.transport === undefined) {
      return Promise.reject(new CollaborationError('collaboration transport is not available', 'TRANSPORT_UNAVAILABLE'))
    }
    const transport = this.transport
    const pendingPromise = this.createPending(current, signal)
    if (signal.aborted) {
      this.trackTask(this.withdrawPending(
        key,
        'SEND_ABORTED',
        'send was cancelled before transmission',
      ))
      return pendingPromise
    }
    const send = (async () => {
      try {
        await transport.sendEnvelope(current.peerNodeId, current.envelope)
      } catch {
        await this.withdrawPending(
          key,
          'TRANSPORT_UNAVAILABLE',
          'the peer did not confirm delivery; the result is unknown',
        )
      }
    })()
    this.trackTask(send.then(() => {}))
    return pendingPromise
  }

  private createPending(record: OutboxRecord, signal: AbortSignal): Promise<SendResult> {
    const key = messageKey(record.linkId, record.messageId)
    if (this.pendingOutbound.has(key)) {
      throw new CollaborationError('the message is already being transmitted', 'DELIVERY_IN_FLIGHT')
    }
    return new Promise<SendResult>((resolve) => {
      const onAbort = (): void => {
        this.trackTask(this.withdrawPending(
          key,
          'SEND_ABORTED',
          'the send was cancelled; the delivery outcome is unknown',
        ))
      }
      const timer = setTimeout(() => {
        this.trackTask(this.withdrawPending(
          key,
          'ACK_TIMEOUT',
          'no acknowledgement arrived before the timeout; the delivery outcome is unknown',
        ))
      }, this.config.transport.ackTimeoutMs)
      timer.unref()
      this.pendingOutbound.set(key, { record, signal, timer, onAbort, resolve })
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private resolvePending(key: string, result: SendResult): void {
    const pending = this.pendingOutbound.get(key)
    if (pending === undefined) return
    this.pendingOutbound.delete(key)
    clearTimeout(pending.timer)
    pending.signal.removeEventListener('abort', pending.onAbort)
    pending.resolve(result)
  }

  private async withdrawPending(key: string, code: string, message: string): Promise<void> {
    const pending = this.pendingOutbound.get(key)
    if (pending === undefined) return
    this.pendingOutbound.delete(key)
    clearTimeout(pending.timer)
    pending.signal.removeEventListener('abort', pending.onAbort)
    let persistFailed = false
    try {
      await this.repository.update((draft) => {
        const record = draft.outbox[key]
        if (record === undefined || record.state !== 'sending') return
        record.state = 'unknown'
        record.updatedAt = this.now().toISOString()
        record.error = { code, message: sanitizeMessage(message) }
      })
    } catch (error) {
      persistFailed = true
      this.logger.error(`dsh-cooperation: could not persist unknown outbound state: ${sanitizeMessage(
        error instanceof Error ? error.message : 'unknown error',
      )}`)
    }
    // An acknowledgement or rejection may already have been committed in the
    // repository queue before this withdrawal ran. Resolve from the durable
    // record when it left `sending`, instead of reporting a contradictory
    // unknown result while status already shows accepted or rejected.
    const latest = this.repository.snapshot().outbox[key]
    if (latest !== undefined && latest.state !== 'sending') {
      this.unpersistedWithdrawals.delete(key)
      pending.resolve(resultFromRecord(latest))
      return
    }
    // The pending timer/waiter is gone and the caller is told unknown even if
    // the durable store rejected the transition. Remember that in memory so
    // status and an explicit retry do not mistake the stale `sending` record
    // for an active transmission that can never settle.
    if (persistFailed) this.unpersistedWithdrawals.add(key)
    pending.resolve({
      status: 'unknown',
      linkId: pending.record.linkId,
      messageId: pending.record.messageId,
      error: { code, message: sanitizeMessage(message) },
    })
  }

  private authorizeSender(linkId: string, senderSessionId: string): ResolvedLinkConfig {
    const link = this.config.links.find(candidate => candidate.id === linkId)
    if (link === undefined) {
      throw new CollaborationError(`link "${linkId}" is not configured`, 'LINK_NOT_FOUND')
    }
    if (link.local.sessionId !== senderSessionId) {
      throw new CollaborationError(
        'the calling Session is not the local endpoint of this link',
        'NOT_AUTHORIZED_SENDER',
      )
    }
    return link
  }

  private envelopeMatchesLink(
    envelope: CollaborationEnvelope,
    link: ResolvedLinkConfig,
  ): boolean {
    return envelope.linkId === link.id
      && envelope.sender.nodeId === this.config.nodeId
      && envelope.sender.sessionId === link.local.sessionId
      && envelope.target.nodeId === link.remote.nodeId
      && envelope.target.sessionId === link.remote.sessionId
  }

  private assertRunning(): void {
    if (!this.started || this.stopping) {
      throw new CollaborationError('collaboration runtime is not running', 'NOT_RUNNING')
    }
  }

  /**
   * Ensure an authenticated connection before any outbox state is written.
   * Individual caller cancellation detaches only this wait; the transport owns
   * the socket attempt and may reuse an incoming connection that arrives instead.
   */
  private async ensureConnection(
    link: ResolvedLinkConfig,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.transport === undefined) {
      throw new CollaborationError('collaboration transport is not available', 'TRANSPORT_UNAVAILABLE')
    }
    if (this.stopping) {
      throw new CollaborationError('collaboration runtime is stopping', 'TRANSPORT_UNAVAILABLE')
    }
    try {
      await this.transport.ensureConnection(link.remote.nodeId, signal)
    } catch (error) {
      if (signal.aborted) {
        throw new CollaborationError(
          'the message was cancelled before a peer connection was established',
          'SEND_ABORTED',
        )
      }
      if (this.stopping) {
        throw new CollaborationError(
          'collaboration runtime stopped before a peer connection was established',
          'TRANSPORT_UNAVAILABLE',
        )
      }
      const detail = error instanceof Error ? sanitizeMessage(error.message) : 'connection failed'
      throw new CollaborationError(
        `could not establish an authenticated connection to peer "${link.remote.nodeId}": ${detail}`,
        'CONNECTION_FAILED',
        { cause: error },
      )
    }
    this.assertConnection(link)
  }

  private assertConnection(link: ResolvedLinkConfig): void {
    if (this.transport === undefined) {
      throw new CollaborationError('collaboration transport is not available', 'TRANSPORT_UNAVAILABLE')
    }
    if (!this.transport.hasConnection(link.remote.nodeId)) {
      throw new CollaborationError(
        `no authenticated connection to peer "${link.remote.nodeId}"`,
        'NO_CONNECTION',
      )
    }
  }

  private allowRate(peerNodeId: string): boolean {
    const now = this.now().getTime()
    const cutoff = now - 60_000
    const bucket = (this.rateBuckets.get(peerNodeId) ?? []).filter(timestamp => timestamp > cutoff)
    if (bucket.length >= this.config.transport.maxMessagesPerMinute) {
      this.rateBuckets.set(peerNodeId, bucket)
      return false
    }
    bucket.push(now)
    this.rateBuckets.set(peerNodeId, bucket)
    return true
  }

  private trackTask(task: Promise<void>): void {
    this.background.add(task)
    void task.finally(() => {
      this.background.delete(task)
    }).catch(() => {})
  }
}
