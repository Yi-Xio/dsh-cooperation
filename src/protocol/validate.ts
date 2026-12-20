import { isPlainObject, isSafeIdentifier, sanitizeMessage, utf8ByteLength } from '../shared/validation.js'
import {
  PROTOCOL_VERSION,
  type CollaborationEnvelope,
  type DeliveryReceipt,
  type MessageAck,
  type MessageAckStatus,
  type ParticipantIdentity,
  type ProtocolResult,
} from './types.js'

const ACK_STATUSES: readonly MessageAckStatus[] = ['accepted', 'duplicate', 'rejected', 'unknown']
const DISALLOWED_CONTENT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function readIdentity(value: unknown, label: string): ProtocolResult<ParticipantIdentity> {
  if (!isPlainObject(value)) return { ok: false, code: 'INVALID_MESSAGE', message: `${label} must be an object` }
  if (!hasOnlyKeys(value, ['nodeId', 'sessionId'])) {
    return { ok: false, code: 'INVALID_MESSAGE', message: `${label} has unexpected fields` }
  }
  const { nodeId, sessionId } = value
  if (!isSafeIdentifier(nodeId) || !isSafeIdentifier(sessionId)) {
    return { ok: false, code: 'INVALID_IDENTITY', message: `${label} has an invalid node or Session` }
  }
  return { ok: true, value: { nodeId, sessionId } }
}

/**
 * Validate an untrusted plain-text message envelope against the protocol and size limits.
 * @param input - parsed JSON value from the wire or a local caller.
 * @param maxMessageBytes - maximum UTF-8 size of the message body.
 * @returns a normalized envelope or a stable validation failure.
 */
export function validateEnvelope(
  input: unknown,
  maxMessageBytes: number,
): ProtocolResult<CollaborationEnvelope> {
  if (!isPlainObject(input)) return { ok: false, code: 'INVALID_MESSAGE', message: 'message must be an object' }
  if (!hasOnlyKeys(input, ['v', 'linkId', 'messageId', 'sender', 'target', 'content', 'sentAt'])) {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'message has unexpected fields' }
  }
  if (input.v !== PROTOCOL_VERSION) {
    return { ok: false, code: 'UNSUPPORTED_PROTOCOL', message: 'unsupported session communication protocol version' }
  }
  if (!isSafeIdentifier(input.linkId) || !isSafeIdentifier(input.messageId)) {
    return { ok: false, code: 'INVALID_IDENTIFIER', message: 'linkId and messageId must be protocol identifiers' }
  }
  const sender = readIdentity(input.sender, 'sender')
  if (!sender.ok) return sender
  const target = readIdentity(input.target, 'target')
  if (!target.ok) return target
  if (sender.value.nodeId === target.value.nodeId && sender.value.sessionId === target.value.sessionId) {
    return { ok: false, code: 'INVALID_IDENTITY', message: 'sender and target must be different Sessions' }
  }
  if (typeof input.content !== 'string') {
    return { ok: false, code: 'INVALID_CONTENT', message: 'message content must be text' }
  }
  if (input.content.trim().length === 0) {
    return { ok: false, code: 'MESSAGE_EMPTY', message: 'message content must contain non-whitespace text' }
  }
  if (DISALLOWED_CONTENT_CONTROLS.test(input.content)) {
    return { ok: false, code: 'INVALID_CONTENT', message: 'message content contains disallowed control characters' }
  }
  if (utf8ByteLength(input.content) > maxMessageBytes) {
    return { ok: false, code: 'MESSAGE_TOO_LARGE', message: `message content exceeds ${maxMessageBytes} bytes` }
  }
  if (typeof input.sentAt !== 'string' || input.sentAt.length > 64 || Number.isNaN(Date.parse(input.sentAt))) {
    return { ok: false, code: 'INVALID_TIMESTAMP', message: 'sentAt must be a valid timestamp' }
  }
  return {
    ok: true,
    value: {
      v: PROTOCOL_VERSION,
      linkId: input.linkId,
      messageId: input.messageId,
      sender: sender.value,
      target: target.value,
      content: input.content,
      sentAt: input.sentAt,
    },
  }
}

/**
 * Validate a receipt against the message and link it claims to describe.
 * @param value - untrusted receipt value.
 * @param messageId - acknowledged message id.
 * @param linkId - acknowledged link id.
 * @returns a normalized receipt or a validation failure.
 */
export function validateReceipt(
  value: unknown,
  messageId: string,
  linkId: string,
): ProtocolResult<DeliveryReceipt> {
  if (!isPlainObject(value)) return { ok: false, code: 'INVALID_MESSAGE', message: 'receipt must be an object' }
  if (!hasOnlyKeys(value, ['linkId', 'messageId', 'targetSessionId', 'deliveredMessageId'])) {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'receipt has unexpected fields' }
  }
  const { linkId: receiptLink, messageId: receiptMessage, targetSessionId, deliveredMessageId } = value
  if (
    !isSafeIdentifier(receiptLink)
    || !isSafeIdentifier(receiptMessage)
    || !isSafeIdentifier(targetSessionId)
    || !isSafeIdentifier(deliveredMessageId)
  ) {
    return { ok: false, code: 'INVALID_RECEIPT', message: 'receipt contains an invalid identifier' }
  }
  if (receiptLink !== linkId || receiptMessage !== messageId) {
    return { ok: false, code: 'INVALID_RECEIPT', message: 'receipt does not match the acknowledged message' }
  }
  return {
    ok: true,
    value: { linkId: receiptLink, messageId: receiptMessage, targetSessionId, deliveredMessageId },
  }
}

/**
 * Validate an untrusted acknowledgement payload.
 * @param input - parsed acknowledgement payload.
 * @returns a normalized acknowledgement or a stable validation failure.
 */
export function validateAck(input: unknown): ProtocolResult<MessageAck> {
  if (!isPlainObject(input)) return { ok: false, code: 'INVALID_MESSAGE', message: 'ack must be an object' }
  if (!hasOnlyKeys(input, ['messageId', 'linkId', 'status', 'code', 'message', 'receipt'])) {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'ack has unexpected fields' }
  }
  if (!isSafeIdentifier(input.messageId) || !isSafeIdentifier(input.linkId)) {
    return { ok: false, code: 'INVALID_IDENTIFIER', message: 'ack identifiers are invalid' }
  }
  if (!ACK_STATUSES.includes(input.status as MessageAckStatus)) {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'ack status is invalid' }
  }
  const status = input.status as MessageAckStatus
  if (input.code !== undefined && (typeof input.code !== 'string' || input.code.length === 0 || input.code.length > 128)) {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'ack code is invalid' }
  }
  if (input.message !== undefined && typeof input.message !== 'string') {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'ack message is invalid' }
  }
  if ((status === 'rejected' || status === 'unknown') && input.code === undefined) {
    return { ok: false, code: 'INVALID_MESSAGE', message: 'rejected and unknown acknowledgements require a code' }
  }
  const ack: MessageAck = {
    messageId: input.messageId,
    linkId: input.linkId,
    status,
  }
  if (typeof input.code === 'string') ack.code = input.code
  if (typeof input.message === 'string') ack.message = sanitizeMessage(input.message)
  if (input.receipt !== undefined) {
    const receipt = validateReceipt(input.receipt, input.messageId, input.linkId)
    if (!receipt.ok) return receipt
    ack.receipt = receipt.value
  }
  if ((status === 'accepted' || status === 'duplicate') && ack.receipt === undefined) {
    return { ok: false, code: 'INVALID_RECEIPT', message: 'accepted and duplicate acknowledgements require a receipt' }
  }
  if ((status === 'rejected' || status === 'unknown') && ack.receipt !== undefined) {
    return { ok: false, code: 'INVALID_RECEIPT', message: 'rejected and unknown acknowledgements must not carry a receipt' }
  }
  return { ok: true, value: ack }
}

/**
 * Build an accepted acknowledgement for a newly delivered or already delivered message.
 * @param envelope - authenticated envelope.
 * @param receipt - inbox receipt.
 * @param duplicate - whether this is a duplicate delivery.
 * @returns a protocol acknowledgement.
 */
export function acceptedAck(
  envelope: CollaborationEnvelope,
  receipt: DeliveryReceipt,
  duplicate: boolean,
): MessageAck {
  return {
    messageId: envelope.messageId,
    linkId: envelope.linkId,
    status: duplicate ? 'duplicate' : 'accepted',
    receipt,
  }
}

/**
 * Build a rejected or unknown acknowledgement.
 * @param envelopeIds - identifiers recoverable from the request.
 * @param status - rejected or unknown.
 * @param code - stable failure code.
 * @param message - bounded explanation.
 * @returns a protocol acknowledgement.
 */
export function failureAck(
  envelopeIds: { messageId: string; linkId: string },
  status: 'rejected' | 'unknown',
  code: string,
  message: string,
): MessageAck {
  return {
    messageId: envelopeIds.messageId,
    linkId: envelopeIds.linkId,
    status,
    code,
    message: sanitizeMessage(message),
  }
}
