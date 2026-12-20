import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { PROTOCOL_VERSION } from '../protocol/types.js'

/** Minimum UTF-8 byte length accepted for a shared peer token. */
export const MIN_TOKEN_BYTES = 16

/** Handshake proof purpose. */
export type ProofKind = 'hello' | 'challenge' | 'ready'

/** Values bound into one handshake proof. */
export interface ProofFields {
  clientNodeId: string
  serverNodeId: string
  clientNonce: string
  serverNonce?: string
}

/**
 * Generate an unpredictable base64url handshake nonce.
 * @returns a 32-byte nonce.
 */
export function createNonce(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * Test whether a shared token meets the minimum strength.
 * @param token - resolved token, if any.
 * @returns whether the token can authenticate a peer.
 */
export function isUsableToken(token: string | undefined): token is string {
  return token !== undefined && Buffer.byteLength(token, 'utf8') >= MIN_TOKEN_BYTES
}

function proofInput(kind: ProofKind, fields: ProofFields): string {
  return JSON.stringify([
    'dsh-cooperation',
    PROTOCOL_VERSION,
    kind,
    fields.clientNodeId,
    fields.serverNodeId,
    fields.clientNonce,
    fields.serverNonce ?? '',
  ])
}

/**
 * Create a mutual-authentication proof for one handshake message.
 * @param token - shared peer token; never serialized into the frame.
 * @param kind - handshake message purpose.
 * @param fields - session identities and nonces bound to this connection.
 * @returns lowercase HMAC-SHA256 hex digest.
 */
export function createProof(token: string, kind: ProofKind, fields: ProofFields): string {
  return createHmac('sha256', Buffer.from(token, 'utf8')).update(proofInput(kind, fields)).digest('hex')
}

/**
 * Verify a handshake proof without leaking timing information.
 * @param token - resolved shared peer token.
 * @param kind - handshake message purpose.
 * @param fields - session identities and nonces bound to this connection.
 * @param proof - candidate hexadecimal proof.
 * @returns whether the proof matches.
 */
export function verifyProof(
  token: string,
  kind: ProofKind,
  fields: ProofFields,
  proof: unknown,
): boolean {
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return false
  const expected = Buffer.from(createProof(token, kind, fields), 'hex')
  const actual = Buffer.from(proof, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
