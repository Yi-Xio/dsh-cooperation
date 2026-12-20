import { type Socket } from 'node:net';
import type { ConnectConfig } from '../config.js';
/** Bounds and cancellation for one on-demand loopback dial. */
export interface DialSocketOptions {
    timeoutMs: number;
    signal: AbortSignal;
}
/**
 * Open one plain TCP socket to a configured loopback dial target.
 *
 * Authentication and framing start only after this resolves. The caller owns
 * the returned socket and must close it if it is not handed to a peer connection.
 * @param target - local loopback endpoint forwarded to the peer listener.
 * @param options - connect timeout and owning transport cancellation.
 * @returns a connected, unauthenticated socket.
 */
export declare function connectLoopbackSocket(target: ConnectConfig, options: DialSocketOptions): Promise<Socket>;
