/**
 * Narrow an unknown value to a plain JSON object.
 * @param value - candidate value.
 * @returns whether the value is a non-array object.
 */
export declare function isPlainObject(value: unknown): value is Record<string, unknown>;
/**
 * Validate an opaque identifier used for nodes, Sessions, links, and messages.
 * @param value - candidate identifier.
 * @returns whether the value fits the protocol's identifier grammar.
 */
export declare function isSafeIdentifier(value: unknown): value is string;
/**
 * Validate a credential reference name used to resolve a token through DSH credentials.
 * @param value - candidate reference name.
 * @returns whether the value is a POSIX-style environment variable name.
 */
export declare function isCredentialRefName(value: unknown): value is string;
/**
 * Return whether a literal address is a loopback address supported by the transport.
 * Hostnames are deliberately rejected so a hosts-file change cannot move the listener or dialer off loopback.
 * @param host - literal IPv4 or IPv6 address.
 * @returns whether the address is loopback.
 */
export declare function isLoopbackHost(host: string): boolean;
/**
 * Measure the UTF-8 encoded size of a text value.
 * @param value - text to measure.
 * @returns encoded byte length.
 */
export declare function utf8ByteLength(value: string): number;
/**
 * Render untrusted error text as one bounded, control-free line for logs and tool records.
 * @param value - text to sanitize.
 * @param maxLength - maximum retained character count.
 * @returns sanitized text, never empty when the input contained visible text.
 */
export declare function sanitizeMessage(value: string, maxLength?: number): string;
