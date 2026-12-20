import { type CollaborationEnvelope, type DeliveryReceipt, type MessageAck, type ProtocolResult } from './types.js';
/**
 * Validate an untrusted plain-text message envelope against the protocol and size limits.
 * @param input - parsed JSON value from the wire or a local caller.
 * @param maxMessageBytes - maximum UTF-8 size of the message body.
 * @returns a normalized envelope or a stable validation failure.
 */
export declare function validateEnvelope(input: unknown, maxMessageBytes: number): ProtocolResult<CollaborationEnvelope>;
/**
 * Validate a receipt against the message and link it claims to describe.
 * @param value - untrusted receipt value.
 * @param messageId - acknowledged message id.
 * @param linkId - acknowledged link id.
 * @returns a normalized receipt or a validation failure.
 */
export declare function validateReceipt(value: unknown, messageId: string, linkId: string): ProtocolResult<DeliveryReceipt>;
/**
 * Validate an untrusted acknowledgement payload.
 * @param input - parsed acknowledgement payload.
 * @returns a normalized acknowledgement or a stable validation failure.
 */
export declare function validateAck(input: unknown): ProtocolResult<MessageAck>;
/**
 * Build an accepted acknowledgement for a newly delivered or already delivered message.
 * @param envelope - authenticated envelope.
 * @param receipt - inbox receipt.
 * @param duplicate - whether this is a duplicate delivery.
 * @returns a protocol acknowledgement.
 */
export declare function acceptedAck(envelope: CollaborationEnvelope, receipt: DeliveryReceipt, duplicate: boolean): MessageAck;
/**
 * Build a rejected or unknown acknowledgement.
 * @param envelopeIds - identifiers recoverable from the request.
 * @param status - rejected or unknown.
 * @param code - stable failure code.
 * @param message - bounded explanation.
 * @returns a protocol acknowledgement.
 */
export declare function failureAck(envelopeIds: {
    messageId: string;
    linkId: string;
}, status: 'rejected' | 'unknown', code: string, message: string): MessageAck;
