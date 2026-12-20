import { type Socket } from 'node:net';
/** Bound loopback listener address. */
export interface ListeningAddress {
    host: string;
    port: number;
}
/**
 * Own one loopback TCP listener and hand raw accepted sockets to the transport.
 *
 * Framing, authentication and peer selection are intentionally outside
 * this class so the server lifecycle stays independent from peer state.
 */
export declare class LoopbackListener {
    private readonly onSocket;
    private readonly onError;
    private server;
    private addressValue;
    /**
     * @param onSocket - receives each accepted socket until the listener closes.
     * @param onError - receives sanitized listener errors after activation.
     */
    constructor(onSocket: (socket: Socket) => void, onError: (error: Error) => void);
    /** Bound address, or undefined before start and after close. */
    get address(): ListeningAddress | undefined;
    /**
     * Bind the loopback port. A bind failure rejects activation.
     * @param host - literal loopback host.
     * @param port - TCP port, or 0 for an ephemeral test port.
     * @returns the actual bound address.
     */
    start(host: string, port: number): Promise<ListeningAddress>;
    /** Stop accepting sockets and wait for the listener handle to close. */
    close(): Promise<void>;
}
