import { isPlainObject, isSafeIdentifier, sanitizeMessage } from '../shared/validation.js'
import type {
  CollaborationEnvelope,
  DeliveryReceipt,
} from '../protocol/types.js'
import { validateEnvelope, validateReceipt } from '../protocol/validate.js'
import {
  STATE_VERSION,
  type CollaborationState,
  type InboxRecord,
  type InboxState,
  type OutboxRecord,
  type OutboxState,
  type StateError,
} from './types.js'

const OUTBOX_STATES: readonly OutboxState[] = ['sending', 'accepted', 'unknown', 'rejected']
const INBOX_STATES: readonly InboxState[] = ['delivering', 'delivered', 'unknown']
const HARD_MAX_MESSAGE_BYTES = 1_048_576
const OUTBOX_KEYS = [
  'messageId', 'linkId', 'peerNodeId', 'state', 'attempts', 'createdAt', 'updatedAt',
  'envelope', 'receipt', 'duplicate', 'error',
] as const
const INBOX_KEYS = [
  'messageId', 'linkId', 'peerNodeId', 'state', 'fingerprint',
  'senderSessionId', 'receivedAt', 'updatedAt', 'receipt', 'error',
] as const
const ERROR_KEYS = ['code', 'message'] as const

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && !Number.isNaN(Date.parse(value))
}

function readError(value: unknown): StateError | undefined {
  if (value === undefined) return undefined
  if (!isPlainObject(value) || !hasOnlyKeys(value, ERROR_KEYS)) {
    throw new Error('stored message error has an invalid shape')
  }
  if (typeof value.code !== 'string' || value.code.length === 0 || value.code.length > 128) {
    throw new Error('stored message error has an invalid code')
  }
  if (typeof value.message !== 'string') throw new Error('stored message error has an invalid message')
  return { code: value.code, message: sanitizeMessage(value.message) }
}

function readReceipt(value: unknown, messageId: string, linkId: string): DeliveryReceipt | undefined {
  if (value === undefined) return undefined
  const result = validateReceipt(value, messageId, linkId)
  if (!result.ok) throw new Error(`stored receipt is invalid: ${result.message}`)
  return result.value
}

function readEnvelope(value: unknown): CollaborationEnvelope {
  const result = validateEnvelope(value, HARD_MAX_MESSAGE_BYTES)
  if (!result.ok) throw new Error(`stored envelope is invalid: ${result.message}`)
  return result.value
}

function readOutbox(key: string, value: unknown): OutboxRecord {
  if (!isPlainObject(value)) throw new Error(`outbox record "${key}" must be an object`)
  if (!hasOnlyKeys(value, OUTBOX_KEYS)) throw new Error(`outbox record "${key}" has unexpected fields`)
  if (!isSafeIdentifier(value.messageId) || !isSafeIdentifier(value.linkId) || !isSafeIdentifier(value.peerNodeId)) {
    throw new Error(`outbox record "${key}" has an invalid identifier`)
  }
  if (typeof value.state !== 'string' || !OUTBOX_STATES.includes(value.state as OutboxState)) {
    throw new Error(`outbox record "${key}" has an invalid state`)
  }
  if (!Number.isInteger(value.attempts) || (value.attempts as number) < 0) {
    throw new Error(`outbox record "${key}" has an invalid attempt count`)
  }
  if (!isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt)) {
    throw new Error(`outbox record "${key}" has an invalid timestamp`)
  }
  if (value.duplicate !== undefined && typeof value.duplicate !== 'boolean') {
    throw new Error(`outbox record "${key}" has an invalid duplicate flag`)
  }
  const envelope = readEnvelope(value.envelope)
  if (envelope.messageId !== value.messageId || envelope.linkId !== value.linkId) {
    throw new Error(`outbox record "${key}" does not match its envelope`)
  }
  if (envelope.target.nodeId !== value.peerNodeId) {
    throw new Error(`outbox record "${key}" targets a different peer`)
  }
  const receipt = readReceipt(value.receipt, value.messageId, value.linkId)
  if (receipt !== undefined && receipt.targetSessionId !== envelope.target.sessionId) {
    throw new Error(`outbox record "${key}" has a receipt for a different target`)
  }
  if (value.state === 'accepted' && receipt === undefined) {
    throw new Error(`outbox record "${key}" is accepted without a receipt`)
  }
  if (value.state !== 'accepted' && receipt !== undefined) {
    throw new Error(`outbox record "${key}" has a receipt while not accepted`)
  }
  const error = readError(value.error)
  return {
    messageId: value.messageId,
    linkId: value.linkId,
    peerNodeId: value.peerNodeId,
    state: value.state as OutboxState,
    attempts: value.attempts as number,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    envelope,
    ...(receipt === undefined ? {} : { receipt }),
    ...(value.duplicate === undefined ? {} : { duplicate: value.duplicate }),
    ...(error === undefined ? {} : { error }),
  }
}

function readInbox(key: string, value: unknown): InboxRecord {
  if (!isPlainObject(value)) throw new Error(`inbox record "${key}" must be an object`)
  if (!hasOnlyKeys(value, INBOX_KEYS)) throw new Error(`inbox record "${key}" has unexpected fields`)
  if (
    !isSafeIdentifier(value.messageId)
    || !isSafeIdentifier(value.linkId)
    || !isSafeIdentifier(value.peerNodeId)
    || !isSafeIdentifier(value.senderSessionId)
  ) {
    throw new Error(`inbox record "${key}" has an invalid identifier`)
  }
  if (typeof value.state !== 'string' || !INBOX_STATES.includes(value.state as InboxState)) {
    throw new Error(`inbox record "${key}" has an invalid state`)
  }
  if (typeof value.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(value.fingerprint)) {
    throw new Error(`inbox record "${key}" has an invalid fingerprint`)
  }
  if (!isTimestamp(value.receivedAt) || !isTimestamp(value.updatedAt)) {
    throw new Error(`inbox record "${key}" has an invalid timestamp`)
  }
  const receipt = readReceipt(value.receipt, value.messageId, value.linkId)
  if (value.state === 'delivered' && receipt === undefined) {
    throw new Error(`inbox record "${key}" is delivered without a receipt`)
  }
  if (value.state !== 'delivered' && receipt !== undefined) {
    throw new Error(`inbox record "${key}" has a receipt while not delivered`)
  }
  const error = readError(value.error)
  return {
    messageId: value.messageId,
    linkId: value.linkId,
    peerNodeId: value.peerNodeId,
    state: value.state as InboxState,
    fingerprint: value.fingerprint,
    senderSessionId: value.senderSessionId,
    receivedAt: value.receivedAt,
    updatedAt: value.updatedAt,
    ...(receipt === undefined ? {} : { receipt }),
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * Validate and rebuild a persisted state document, rejecting malformed records.
 * @param value - parsed JSON state.
 * @returns freshly built state without unknown fields.
 */
export function validateState(value: unknown): CollaborationState {
  if (!isPlainObject(value)) throw new Error('state must be an object')
  if (!hasOnlyKeys(value, ['version', 'outbox', 'inbox'])) throw new Error('state has unexpected fields')
  if (value.version !== STATE_VERSION) throw new Error('state version is not supported')
  if (!isPlainObject(value.outbox) || !isPlainObject(value.inbox)) {
    throw new Error('state outbox and inbox must be objects')
  }
  const outbox: Record<string, OutboxRecord> = {}
  for (const [key, record] of Object.entries(value.outbox)) {
    const normalized = readOutbox(key, record)
    if (key !== `${normalized.linkId}\u0000${normalized.messageId}`) {
      throw new Error(`outbox record "${key}" is stored under the wrong key`)
    }
    outbox[key] = normalized
  }
  const inbox: Record<string, InboxRecord> = {}
  for (const [key, record] of Object.entries(value.inbox)) {
    const normalized = readInbox(key, record)
    if (key !== `${normalized.linkId}\u0000${normalized.messageId}`) {
      throw new Error(`inbox record "${key}" is stored under the wrong key`)
    }
    inbox[key] = normalized
  }
  return { version: STATE_VERSION, outbox, inbox }
}
