/** Minimum UTF-8 byte length accepted for a shared peer token. */
export declare const MIN_TOKEN_BYTES = 16;
/** Handshake proof purpose. */
export type ProofKind = 'hello' | 'challenge' | 'ready';
/** Values bound into one handshake proof. */
export interface ProofFields {
    clientNodeId: string;
    serverNodeId: string;
    clientNonce: string;
    serverNonce?: string;
}
/**
 * Generate an unpredictable base64url handshake nonce.
 * @returns a 32-byte nonce.
 */
export declare function createNonce(): string;
/**
 * Test whether a shared token meets the minimum strength.
 * @param token - resolved token, if any.
 * @returns whether the token can authenticate a peer.
 */
export declare function isUsableToken(token: string | undefined): token is string;
/**
 * Create a mutual-authentication proof for one handshake message.
 * @param token - shared peer token; never serialized into the frame.
 * @param kind - handshake message purpose.
 * @param fields - session identities and nonces bound to this connection.
 * @returns lowercase HMAC-SHA256 hex digest.
 */
export declare function createProof(token: string, kind: ProofKind, fields: ProofFields): string;
/**
 * Verify a handshake proof without leaking timing information.
 * @param token - resolved shared peer token.
 * @param kind - handshake message purpose.
 * @param fields - session identities and nonces bound to this connection.
 * @param proof - candidate hexadecimal proof.
 * @returns whether the proof matches.
 */
export declare function verifyProof(token: string, kind: ProofKind, fields: ProofFields, proof: unknown): boolean;
