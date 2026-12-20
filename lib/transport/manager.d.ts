import type { CollaborationEnvelope, MessageAck } from '../protocol/types.js';
import type { ResolvedTransportConfig } from '../config.js';
import { type TokenResolver } from './connection.js';
/** Narrow logger used by the transport. */
export interface TransportLogger {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
}
/** Runtime callbacks consumed by the transport. */
export interface TransportHandlers {
    /** Validate and deliver one envelope; return the acknowledgement to send back. */
    handleEnvelope(peerNodeId: string, envelope: unknown): Promise<MessageAck>;
    /** Observe one acknowledgement from a peer. */
    handleAck(peerNodeId: string, ack: unknown): void;
    /** Report that the active connection for a peer was lost or replaced. */
    handlePeerDisconnected(peerNodeId: string): void;
}
/** Options for {@link TransportManager}. */
export interface TransportManagerOptions {
    nodeId: string;
    transport: ResolvedTransportConfig;
    resolveToken: TokenResolver;
    handlers: TransportHandlers;
    logger: TransportLogger;
}
/** Connection state shown by diagnostics. */
export type PeerConnectionState = 'connected' | 'connecting' | 'waiting' | 'stopped';
/** Diagnostic view of one peer. */
export interface PeerStatus {
    peerId: string;
    state: PeerConnectionState;
    connected: boolean;
    lastError?: string;
    since?: string;
}
/** Diagnostic view of the transport. */
export interface TransportStatus {
    listening?: {
        host: string;
        port: number;
    };
    peers: PeerStatus[];
}
/** Narrow transport contract consumed by the collaboration runtime. */
export interface CollaborationTransport {
    start(): Promise<void>;
    stop(): Promise<void>;
    /**
     * Incrementally replace peer endpoints and token references without closing
     * the listener or connections for unaffected peers. Peers listed in
     * `resetPeerIds` lose their active socket so a rotated credential must
     * authenticate again; removed peers are rejected and their waiters fail.
     */
    updateConfig?(config: ResolvedTransportConfig, resetPeerIds?: readonly string[]): void;
    /**
     * Resolve once an authenticated connection to the peer exists. If none exists
     * and the peer has a loopback connect target, start (or join) one dial attempt.
     * A caller's abort signal stops only that caller's wait.
     */
    ensureConnection(peerNodeId: string, signal?: AbortSignal): Promise<void>;
    sendEnvelope(peerNodeId: string, envelope: CollaborationEnvelope): Promise<void>;
    hasConnection(peerNodeId: string): boolean;
    status(): TransportStatus;
}
/**
 * Own loopback listeners and on-demand outbound dialing, with one authenticated
 * connection per peer.
 *
 * Starting the manager only binds the configured listener. Outbound sockets are
 * opened on demand by {@link ensureConnection} or as a retry after the active
 * connection was lost. {@link PeerConnection} owns per-socket authentication and
 * framing; this class owns peer selection, diagnostics, and waiters.
 */
export declare class TransportManager implements CollaborationTransport {
    private readonly nodeId;
    private config;
    private readonly resolveToken;
    private readonly handlers;
    private readonly logger;
    private readonly timing;
    private readonly listener;
    private readonly connections;
    private readonly active;
    private readonly inboundChains;
    private readonly peerStatus;
    private readonly waiters;
    private readonly dialAttempts;
    private startPromise;
    private stopPromise;
    private stopped;
    private readonly abort;
    /** @param options - transport configuration, token resolver, callbacks, and logger. */
    constructor(options: TransportManagerOptions);
    /**
     * Start the configured listener only. No outbound connection is attempted here.
     * A listener bind failure rejects activation.
     */
    start(): Promise<void>;
    /** Stop listening, close every socket, and wait for in-flight dials and inbound work. */
    stop(): Promise<void>;
    /**
     * Apply a peer-only configuration change while keeping the listener and all
     * unaffected peer sockets alive. Listener, timing, and frame limits are
     * immutable for this running transport; they require a coordinated restart.
     */
    updateConfig(next: ResolvedTransportConfig, resetPeerIds?: readonly string[]): void;
    /**
     * Detach the active socket and close every still-authenticating socket for
     * one peer before a rotated credential can be reused. A handshake that
     * already read the old token must not become active after the rotation.
     * In-flight sends on the active socket become unknown; other peers are
     * untouched.
     */
    private retirePeerConnection;
    /**
     * Wait for an authenticated peer connection, dialing its configured loopback
     * target when none is active. Concurrent callers share one dial attempt; once
     * connected, the same socket is used for both directions.
     */
    ensureConnection(peerNodeId: string, signal?: AbortSignal): Promise<void>;
    /** Send one envelope on the authenticated connection for a peer. */
    sendEnvelope(peerNodeId: string, envelope: CollaborationEnvelope): Promise<void>;
    /** Whether an authenticated connection to a peer is currently active. */
    hasConnection(peerNodeId: string): boolean;
    /** Snapshot transport state without credentials or message bodies. */
    status(): TransportStatus;
    private doStart;
    private acceptSocket;
    private trackConnection;
    /**
     * Install one authenticated connection. An active incumbent is replaced only
     * when the deterministic rule selects the candidate; otherwise the duplicate
     * candidate is closed without disturbing the incumbent.
     */
    private registerConnection;
    private connectionFailed;
    private connectionClosed;
    private setPeerError;
    private addWaiter;
    private removeWaiter;
    private resolveWaiters;
    private rejectWaiters;
    private rejectAllWaiters;
    /**
     * Start one shared outbound dial attempt for a peer. The attempt lives until
     * authentication succeeds or fails; individual ensure callers may stop waiting
     * without cancelling the socket work for other callers.
     */
    private startDialAttempt;
    private runDialAttempt;
    private readonly onAppFrame;
}
