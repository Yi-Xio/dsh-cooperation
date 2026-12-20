import type { CollaborationEnvelope } from './types.js';
/**
 * Render the transport-owned header that accompanies the sender's plain text.
 * The header is generated from the authenticated envelope; the body is unchanged.
 * @param envelope - validated message envelope.
 * @returns model-facing origin header text.
 */
export declare function renderEnvelopeHeader(envelope: CollaborationEnvelope): string;
