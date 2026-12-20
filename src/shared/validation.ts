import { isIP } from 'node:net'

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Narrow an unknown value to a plain JSON object.
 * @param value - candidate value.
 * @returns whether the value is a non-array object.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate an opaque identifier used for nodes, Sessions, links, and messages.
 * @param value - candidate identifier.
 * @returns whether the value fits the protocol's identifier grammar.
 */
export function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && SAFE_IDENTIFIER.test(value)
}

/**
 * Validate a credential reference name used to resolve a token through DSH credentials.
 * @param value - candidate reference name.
 * @returns whether the value is a POSIX-style environment variable name.
 */
export function isCredentialRefName(value: unknown): value is string {
  return typeof value === 'string' && CREDENTIAL_REF.test(value)
}

/**
 * Return whether a literal address is a loopback address supported by the transport.
 * Hostnames are deliberately rejected so a hosts-file change cannot move the listener or dialer off loopback.
 * @param host - literal IPv4 or IPv6 address.
 * @returns whether the address is loopback.
 */
export function isLoopbackHost(host: string): boolean {
  const family = isIP(host)
  if (family === 4) return host.split('.')[0] === '127'
  if (family === 6) return host === '::1' || host === '0:0:0:0:0:0:0:1'
  return false
}

/**
 * Measure the UTF-8 encoded size of a text value.
 * @param value - text to measure.
 * @returns encoded byte length.
 */
export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Render untrusted error text as one bounded, control-free line for logs and tool records.
 * @param value - text to sanitize.
 * @param maxLength - maximum retained character count.
 * @returns sanitized text, never empty when the input contained visible text.
 */
export function sanitizeMessage(value: string, maxLength = 512): string {
  const normalized = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, Math.max(0, maxLength - 1))}…`
}
