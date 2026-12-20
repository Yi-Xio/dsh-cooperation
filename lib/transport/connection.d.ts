import type { Socket } from 'node:net';
import type { CollaborationEnvelope, MessageAck } from '../protocol/types.js';
import { type InboundAppFrame } from './frames.js';
/** Connection role in the mutual-authentication handshake. */
export type ConnectionRole = 'initiator' | 'acceptor';
/** Timing bounds used by one connection. */
export interface ConnectionTiming {
    handshakeTimeoutMs: number;
    heartbeatIntervalMs: number;
    idleTimeoutMs: number;
    maxFrameBytes: number;
}
/** Safe failure metadata for a failed connection. */
export interface ConnectionFailure {
    code: string;
    message: string;
    peerNodeId?: string;
}
/** Failure thrown by `ready` when a connection cannot authenticate. */
export declare class ConnectionError extends Error {
    readonly failure: ConnectionFailure;
    readonly name = "ConnectionError";
    /**
     * @param failure - stable failure details.
     */
    constructor(failure: ConnectionFailure);
}
/** Reason a connection stopped. */
export type ConnectionCloseReason = 'closed' | 'handshake-failed' | 'idle-timeout' | 'io-error' | 'peer-closed' | 'local-close' | 'protocol-error';
/** Closed-connection state returned to the owning transport manager. */
export interface ConnectionClose {
    reason: ConnectionCloseReason;
    failure?: ConnectionFailure;
}
/** Resolve the shared token for a remote node. */
export type TokenResolver = (peerNodeId: string) => Promise<string | undefined>;
/** Callback for authenticated application frames. */
export type AppFrameHandler = (connection: PeerConnection, frame: InboundAppFrame) => void;
/** Options accepted by one socket connection. */
export interface ConnectionOptions {
    socket: Socket;
    role: ConnectionRole;
    localNodeId: string;
    /** Required for an initiator: the remote node it expects to reach. */
    expectedPeerNodeId?: string;
    timing: ConnectionTiming;
    resolveToken: TokenResolver;
    onAppFrame: AppFrameHandler;
}
/**
 * One authenticated, framed TCP connection.
 *
 * The class owns only the socket, handshake, heartbeat, and framing. Message
 * authorization and delivery belong to the collaboration runtime above it.
 */
export declare class PeerConnection {
    private readonly socket;
    private readonly role;
    private readonly localNodeId;
    private readonly expectedPeerNodeId;
    private readonly timing;
    private readonly resolveToken;
    private readonly onAppFrame;
    private readonly decoder;
    private readonly readyDeferred;
    private readonly closedDeferred;
    private state;
    private closedFlag;
    private peerNodeIdValue;
    private token;
    private clientNonce;
    private serverNonce;
    private failure;
    private closeReason;
    private handshakeTimer;
    private heartbeatTimer;
    private lastReceivedAt;
    private writeChain;
    private deferredPayloads;
    private deferredFlushScheduled;
    private readySettled;
    private closedDeferredSettled;
    /** Resolves with the authenticated peer node id, or rejects with ConnectionError. */
    readonly ready: Promise<string>;
    /** Resolves after the socket has closed. */
    readonly closed: Promise<ConnectionClose>;
    /**
     * @param options - socket and authentication settings.
     */
    constructor(options: ConnectionOptions);
    /** Remote node identity known from configuration or the hello frame. */
    get peerNodeId(): string | undefined;
    /** Whether the connection completed mutual authentication. */
    get authenticated(): boolean;
    /** Whether this socket was dialed locally rather than accepted by the listener. */
    get isInitiator(): boolean;
    /**
     * Node id that initiated this TCP connection. For an acceptor this is known
     * only after the peer hello has been received and authenticated.
     */
    get initiatorNodeId(): string | undefined;
    /**
     * Send one validated collaboration envelope.
     * @param envelope - authorized envelope produced by the plugin runtime.
     * @returns after the frame is handed to the kernel write queue.
     */
    sendMessage(envelope: CollaborationEnvelope): Promise<void>;
    /**
     * Send one protocol acknowledgement.
     * @param ack - acknowledgement produced by the receiving runtime.
     * @returns after the frame is handed to the kernel write queue.
     */
    sendAck(ack: MessageAck): Promise<void>;
    /**
     * Close the connection and release its timers.
     * @param reason - local close reason.
     */
    close(reason?: ConnectionCloseReason): void;
    private initiate;
    private acceptHello;
    private handleChallenge;
    private handleReady;
    private finishAuthentication;
    private heartbeat;
    private readonly onData;
    private scheduleDeferredFlush;
    private handlePayload;
    private handleAuthenticatedFrame;
    private sendAuthenticatedFrame;
    private sendFrame;
    private readonly onSocketError;
    private readonly onSocketEnd;
    private readonly onSocketClose;
    private terminate;
    private clearTimers;
    private clearHandshakeTimer;
    private rejectReadyIfPending;
}
