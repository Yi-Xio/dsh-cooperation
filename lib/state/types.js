/** Current durable state format version. */
export const STATE_VERSION = 2;
/**
 * Create an empty state document.
 * @returns fresh state with no records.
 */
export function emptyState() {
    return { version: STATE_VERSION, outbox: {}, inbox: {} };
}
/**
 * Build the collision-free record key for one link's message id.
 * @param linkId - link identifier.
 * @param messageId - message identifier.
 * @returns internal state key.
 */
export function messageKey(linkId, messageId) {
    return `${linkId}\u0000${messageId}`;
}
//# sourceMappingURL=types.js.map