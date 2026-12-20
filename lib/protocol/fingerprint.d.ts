import type { CollaborationEnvelope } from './types.js';
/**
 * Hash the semantic envelope so a repeated message id with different content is detected.
 * Field order is fixed and independent of the JSON object order received over the wire.
 * @param envelope - validated envelope.
 * @returns lowercase SHA-256 hex digest.
 */
export declare function envelopeFingerprint(envelope: CollaborationEnvelope): string;
