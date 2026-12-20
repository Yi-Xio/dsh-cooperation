import type { Context } from '@deepseek-ai/cordis';
import { type ResolvedConfig } from '../config.js';
import { type CollaborationLogger, type SendInput, type RetryInput, type CollaborationStatus } from '../runtime/collaboration.js';
import type { SendResult } from '../protocol/types.js';
import type { ManagedConnectResult, ManagedRemoveOutcome } from './types.js';
/** Product-facing local connection intent. */
export interface ManagedConnectInput {
    senderSessionId: string;
    host: string;
    targetSession: string;
    allowResume: boolean;
    signal: AbortSignal;
}
/** Internal options for tests and isolated acceptance. */
export interface ManagedServiceOptions {
    ctx: Context;
    stateDir: string;
    baseConfig: ResolvedConfig;
    logger: CollaborationLogger;
    sshCommand?: string;
    remoteStateDir?: string;
    locatorDir?: string;
    remoteLocatorDir?: string;
}
/**
 * Product-level automatic Session communication manager. It owns the persistent
 * node identity, generic Session links, private per-peer credentials, loopback
 * control endpoint, and supervised SSH forwarding children. Existing
 * {@link CollaborationRuntime} still owns link authorization and text delivery.
 */
export declare class ManagedCollaboration {
    private readonly ctx;
    private readonly stateDir;
    private readonly baseConfig;
    private readonly logger;
    private readonly sshCommand;
    private readonly remoteStateDir;
    private readonly locatorDir;
    private readonly remoteLocatorDir;
    private readonly store;
    private readonly lifecycle;
    private repository;
    private runtime;
    private tunnels;
    private control;
    private readonly controlSockets;
    private state;
    private operation;
    private outboundQueue;
    private startPromise;
    private stopPromise;
    private lock;
    private locatorPublished;
    private pendingPairings;
    private stopping;
    /**
     * @param options - plugin context, private state directory, defaults, and logger.
     */
    constructor(options: ManagedServiceOptions);
    /** Load/generate identity, bind loopback endpoints, and restore automatic tunnels. */
    start(): Promise<void>;
    private doStart;
    private cleanupResources;
    /** Stop tunnels, control endpoint, networking, and pending timers. */
    stop(): Promise<void>;
    /** Delegate message sending to the currently configured runtime. */
    send(input: SendInput): Promise<SendResult>;
    /** Delegate explicit unknown-message retry to the current runtime. */
    retry(input: RetryInput): Promise<SendResult>;
    /** Delegate status scoped to the calling Session. */
    statusFor(senderSessionId: string): CollaborationStatus;
    private requireRuntime;
    private enqueue;
    private runtimeConfig;
    private installRuntime;
    private replaceRuntime;
    private saveToken;
    private readToken;
    private restoreToken;
    private reservedPorts;
    private allocateDistinctPort;
    private resolveTargetSession;
    private startControlServer;
    private acceptControl;
    private controlError;
    private acceptInvite;
    /**
     * Register a generic link from this ordinary Session to a remote ordinary Session.
     * All transport identities, credentials, and forwarding are provisioned internally.
     * Concurrent outbound registrations are serialized so each local commit
     * observes the response order of the remote credential rotations it caused,
     * without holding the per-instance state queue during the SSH round trip.
     * @param input - local caller, SSH host, target Session reference, and resume policy.
     * @returns model-facing link summary.
     */
    connect(input: ManagedConnectInput): Promise<ManagedConnectResult>;
    private connectExclusive;
    private commitConnect;
    /**
     * Remove one generic local Session link, revoke its per-peer credential when
     * no link to that peer remains, and notify the peer when this side owns the
     * SSH route. Local revocation succeeds even when the peer is offline.
     * @param input - calling Session, optional link id, and cancellation.
     */
    remove(input: {
        senderSessionId: string;
        linkId?: string;
        signal: AbortSignal;
    }): Promise<ManagedRemoveOutcome>;
    private removeLocal;
    private acceptRemove;
}
