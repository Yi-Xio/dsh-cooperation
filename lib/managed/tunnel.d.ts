import type { CollaborationLogger } from '../runtime/collaboration.js';
/** Loopback port mapping for one plugin-managed SSH child. */
export interface ManagedTunnelSpec {
    peerId: string;
    host: string;
    /** Local plugin listener forwarded to the peer through `-R`. */
    localListenerPort: number;
    /** Local loopback dial target forwarded to the peer through `-L`. */
    localForwardPort: number;
    /** Peer listener reached through `-L`. */
    remoteListenerPort: number;
    /** Peer loopback dial target bound through `-R`. */
    remoteForwardPort: number;
    /** Optional command override used by isolated tests. */
    command?: string;
    /** Optional readiness budget. */
    readyTimeoutMs?: number;
}
/**
 * Supervises plugin-owned SSH forwarding children. It restores only the
 * encrypted loopback forwarding path; application connections still dial on
 * demand when the user's Agent sends or explicitly retries a message.
 */
export declare class ManagedTunnelManager {
    private readonly logger;
    private readonly entries;
    private stopped;
    /**
     * @param logger - plugin logger; never receives credentials.
     */
    constructor(logger: CollaborationLogger);
    /**
     * Ensure one supervised tunnel for a peer and wait until its local forward
     * accepts connections. Repeated calls for the same mapping join the running
     * child.
     * @param spec - loopback mappings and SSH host.
     */
    ensure(spec: ManagedTunnelSpec): Promise<void>;
    /** Stop one peer tunnel and wait for the child to close. */
    stopPeer(peerId: string): Promise<void>;
    /** Stop supervision and every child process, clearing all timers. */
    stop(): Promise<void>;
    private spawnChild;
    private scheduleRestart;
    private waitReady;
    private stopEntry;
}
