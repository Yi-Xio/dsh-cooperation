import { type CollaborationState } from './types.js';
/**
 * Validate and rebuild a persisted state document, rejecting malformed records.
 * @param value - parsed JSON state.
 * @returns freshly built state without unknown fields.
 */
export declare function validateState(value: unknown): CollaborationState;
