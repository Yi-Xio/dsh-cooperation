import type {
  CollaborationEnvelope,
  DeliveryReceipt,
} from '../protocol/types.js'

/** Current durable state format version. */
export const STATE_VERSION = 2

/** Durable record for one outbound message. */
export type OutboxState = 'sending' | 'accepted' | 'unknown' | 'rejected'

/** Durable record for one inbound message. */
export type InboxState = 'delivering' | 'delivered' | 'unknown'

/** Bounded failure stored with a message record. */
export interface StateError {
  code: string
  message: string
}

/** One outbound message. The full envelope is retained so an unknown result can be retried with the same id. */
export interface OutboxRecord {
  messageId: string
  linkId: string
  peerNodeId: string
  state: OutboxState
  attempts: number
  createdAt: string
  updatedAt: string
  envelope: CollaborationEnvelope
  receipt?: DeliveryReceipt
  duplicate?: boolean
  error?: StateError
}

/** One inbound message. The body is not persisted; the fingerprint detects conflicting reuse of an id. */
export interface InboxRecord {
  messageId: string
  linkId: string
  peerNodeId: string
  state: InboxState
  fingerprint: string
  senderSessionId: string
  receivedAt: string
  updatedAt: string
  receipt?: DeliveryReceipt
  error?: StateError
}

/** Complete plugin-owned durable state. It never writes to Session persistence. */
export interface CollaborationState {
  version: typeof STATE_VERSION
  outbox: Record<string, OutboxRecord>
  inbox: Record<string, InboxRecord>
}

/**
 * Create an empty state document.
 * @returns fresh state with no records.
 */
export function emptyState(): CollaborationState {
  return { version: STATE_VERSION, outbox: {}, inbox: {} }
}

/**
 * Build the collision-free record key for one link's message id.
 * @param linkId - link identifier.
 * @param messageId - message identifier.
 * @returns internal state key.
 */
export function messageKey(linkId: string, messageId: string): string {
  return `${linkId}\u0000${messageId}`
}
