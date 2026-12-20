import { createHash } from 'node:crypto'
import type { CollaborationEnvelope } from './types.js'

/**
 * Hash the semantic envelope so a repeated message id with different content is detected.
 * Field order is fixed and independent of the JSON object order received over the wire.
 * @param envelope - validated envelope.
 * @returns lowercase SHA-256 hex digest.
 */
export function envelopeFingerprint(envelope: CollaborationEnvelope): string {
  const canonical = JSON.stringify([
    envelope.v,
    envelope.linkId,
    envelope.messageId,
    envelope.sender.nodeId,
    envelope.sender.sessionId,
    envelope.target.nodeId,
    envelope.target.sessionId,
    envelope.content,
    envelope.sentAt,
  ])
  return createHash('sha256').update(canonical).digest('hex')
}
