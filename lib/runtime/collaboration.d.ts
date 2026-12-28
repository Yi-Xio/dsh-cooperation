import type { RuntimeConfig } from '../config.js';
import { type MessageAck, type SendResult } from '../protocol/types.js';
import type { SessionGateway } from '../session/gateway.js';
import type { StateRepository } from '../state/store.js';
import { type CollaborationTransport, type PeerStatus, type TransportHandlers } from '../transport/manager.js';
/** Narrow logger contract. */
export interface CollaborationLogger {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
}
/** Factory that wires the runtime callbacks into a transport manager. */
export type TransportFactory = (handlers: TransportHandlers) => CollaborationTransport;
/** Options for {@link CollaborationRuntime}. */
export interface CollaborationRuntimeOptions {
    config: RuntimeConfig;
    repository: StateRepository;
    gateway: SessionGateway;
    transportFactory: TransportFactory;
    logger: CollaborationLogger;
    /** Clock injection for tests. */
    now?: () => Date;
    /** Message-id injection for deterministic tests. */
    newMessageId?: () => string;
}
/** Input accepted by the send path. */
export interface SendInput {
    linkId: string;
    senderSessionId: string;
    message: string;
    signal: AbortSignal;
    /**
     * Optional plugin-owned stable identity for an idempotent orchestration
     * step. Existing records are never duplicated; unknown records follow the
     * same explicit retry path as {@link RetryInput}.
     */
    messageId?: string;
}
/** Input accepted by the retry path. */
export interface RetryInput {
    linkId: string;
    messageId: string;
    senderSessionId: string;
    signal: AbortSignal;
}
/** Counts for one link's message states. */
export interface LinkCounts {
    outbox: {
        accepted: number;
        sending: number;
        unknown: number;
        rejected: number;
    };
    inbox: {
        delivered: number;
        delivering: number;
        unknown: number;
    };
}
/** Diagnostic view of one configured Session link. */
export interface LinkStatus {
    id: string;
    localNodeId: string;
    localSessionId: string;
    remoteNodeId: string;
    remoteSessionId: string;
    allowResume: boolean;
    peerConnected: boolean;
    counts: LinkCounts;
}
/** One outbound or inbound record that is not in a normal terminal state. */
export interface MessageIssue {
    direction: 'outbound' | 'inbound';
    linkId: string;
    messageId: string;
    state: string;
    updatedAt: string;
    retryable: boolean;
    error?: {
        code: string;
        message: string;
    };
}
/** Bounded status document returned by the status tool. */
export interface CollaborationStatus {
    nodeId: string;
    listening?: {
        host: string;
        port: number;
    };
    peers: PeerStatus[];
    links: LinkStatus[];
    issues: MessageIssue[];
}
/**
 * Coordinates authorized sends, durable receipts, retries, and inbound deduplication.
 *
 * The transport is business-agnostic: all sender and target identities are
 * derived from configured Session links and the authenticated peer. The model
 * supplies only a link reference, an arbitrary text body, and transport ids.
 */
export declare class CollaborationRuntime {
    private config;
    private readonly repository;
    private readonly gateway;
    private readonly transportFactory;
    private readonly logger;
    private readonly now;
    private readonly newMessageId;
    private readonly lifecycle;
    private readonly pendingOutbound;
    private readonly unpersistedWithdrawals;
    private readonly inflightInbound;
    private readonly rateBuckets;
    private readonly background;
    private transport;
    private startPromise;
    private stopPromise;
    private started;
    private stopping;
    /** @param options - resolved configuration and injected capabilities. */
    constructor(options: CollaborationRuntimeOptions);
    /** Start the configured transport. */
    start(): Promise<void>;
    /**
     * Apply generic link/peer changes to the running runtime without stopping
     * unrelated peer connections. Rotated or removed peers lose their socket;
     * affected in-flight outbound records become unknown through the normal
     * disconnect callback. Listener, private state location, and transport
     * timing remain immutable while running.
     */
    updateConfig(next: RuntimeConfig, resetPeerIds?: readonly string[]): void;
    /** Stop transport, leave pending sends as unknown, and wait for tracked state updates. */
    stop(): Promise<void>;
    /**
     * Authorize and send arbitrary plain text to the remote endpoint of one link.
     * @param input - link id, calling Session, text body, and cancellation.
     * @returns a status distinguishing accepted, rejected, and unknown delivery.
     */
    send(input: SendInput): Promise<SendResult>;
    /**
     * Retry an outbound message whose result is unknown, reusing the same id and envelope.
     * Accepted messages are returned without sending. Rejected messages require a new message.
     * @param input - link, original message id, and caller Session.
     * @returns the resulting delivery status.
     */
    retry(input: RetryInput): Promise<SendResult>;
    /**
     * Build a status view scoped to links involving the calling Session.
     * @param senderSessionId - calling ordinary Session id.
     * @returns bounded diagnostics with no message bodies or credentials.
     */
    statusFor(senderSessionId: string): CollaborationStatus;
    /**
     * Validate and process one untrusted envelope from an authenticated peer.
     * @param peerNodeId - peer identity established by mutual authentication.
     * @param rawEnvelope - parsed message payload.
     * @returns acknowledgement to send to the peer.
     */
    handleEnvelope(peerNodeId: string, rawEnvelope: unknown): Promise<MessageAck>;
    /** Observe an acknowledgement from an authenticated peer. */
    handleAck(peerNodeId: string, rawAck: unknown): void;
    /** Mark pending sends for a lost connection as unknown. */
    handlePeerDisconnected(peerNodeId: string): void;
    private processInbound;
    private markInboundUnknown;
    private applyAck;
    private transmit;
    private createPending;
    private resolvePending;
    private withdrawPending;
    private authorizeSender;
    private envelopeMatchesLink;
    private assertRunning;
    /**
     * Ensure an authenticated connection before any outbox state is written.
     * Individual caller cancellation detaches only this wait; the transport owns
     * the socket attempt and may reuse an incoming connection that arrives instead.
     */
    private ensureConnection;
    private assertConnection;
    private allowRate;
    private trackTask;
}
