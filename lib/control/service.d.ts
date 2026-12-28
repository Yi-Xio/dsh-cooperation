import type { Context } from '@deepseek-ai/cordis';
import type { ManagedCollaboration } from '../managed/service.js';
import { type ManagedSshOptions } from '../managed/remote.js';
import type { ManagedControlResponse } from '../managed/types.js';
import { DshSessionControlAdapter } from './dsh-adapter.js';
import type { CreateInput, CreateReport, InspectInput, RemoteSessionControlRequest, RenameInput, RenameReport, SessionSnapshot } from './types.js';
/** Runtime dependencies for the Session-control domain. */
export type SessionControlRelay = <Result>(host: string, request: RemoteSessionControlRequest, signal: AbortSignal, options: ManagedSshOptions) => Promise<ManagedControlResponse<Result>>;
/** Runtime dependencies for the Session-control domain. */
export interface SessionControlOptions {
    ctx: Context;
    stateDir: string;
    managed: Pick<ManagedCollaboration, 'nodeId' | 'connect' | 'send' | 'retry' | 'remove' | 'hasLocalLink' | 'localLinkId'> & Partial<Pick<ManagedCollaboration, 'wasLocalLinkRemoved' | 'setLinkRemovalObserver'>>;
    adapter?: DshSessionControlAdapter;
    maxPromptBytes: number;
    retentionDays?: number;
    sshCommand?: string;
    remoteStateDir?: string;
    remoteLocatorDir?: string;
    relayTimeoutMs?: number;
    now?: () => Date;
    /** Test seam for the SSH relay; normal deployments use {@link relaySessionControl}. */
    relayControl?: SessionControlRelay;
}
/**
 * Product-level Session control domain. It owns the idempotent create state
 * machine, passive observation, rename, and target-side handling of restricted
 * SSH control actions. Existing messaging remains the delivery transport.
 */
export declare class SessionControlService {
    private readonly managed;
    private readonly adapter;
    private readonly options;
    private readonly now;
    private readonly relayControl;
    private readonly lifecycle;
    private repository;
    private stopping;
    private startPromise;
    private readonly operations;
    private readonly targetLocks;
    private readonly observedLinks;
    private readonly active;
    private readonly revokedLinks;
    /** @param options - Host context, private directory, manager seam, and optional test controls. */
    constructor(options: SessionControlOptions);
    /** Open private control state. */
    start(): Promise<void>;
    /** Stop accepting new work and wait for already admitted operations to settle. */
    stop(): Promise<void>;
    private track;
    private repo;
    private rememberRevokedLink;
    private recordLinkRevocation;
    private nodeId;
    private relayOptions;
    /**
     * Recover automatic links that were committed in the manager's durable
     * ledger before the source operation could persist their link id. This keeps
     * an explicit later removal distinguishable from a link that never existed.
     */
    private reconcileEstablishedLinks;
    /**
     * Inspect one explicitly named ordinary Session locally or over SSH.
     * @param input - target identity, optional SSH host, and cancellation.
     * @returns passive point-in-time snapshot.
     */
    inspect(input: InspectInput): Promise<SessionSnapshot>;
    private runInspect;
    /**
     * Rename one explicitly named ordinary Session locally or over SSH.
     * @param input - target identity, raw title, optional SSH host, and cancellation.
     * @returns actual normalized title and committed sequence.
     */
    rename(input: RenameInput): Promise<RenameReport>;
    private runRename;
    private relayFailure;
    private throwRelayFailure;
    private operationTerminal;
    private reportFor;
    private updateOperation;
    /**
     * Create one ordinary Session with optional title and initial prompt,
     * reporting every stage and preserving the operation reference for retries.
     * @param input - request fields or an operation reference, caller, and cancellation.
     * @returns staged report; domain failures after admission are represented in stages.
     */
    create(input: CreateInput): Promise<CreateReport>;
    private runCreate;
    private executeCreate;
    private completeLocalPrompt;
    private linkRevocationObserved;
    private linkExplicitlyRemoved;
    private settleRevokedLink;
    private removeRetiredLink;
    private settleConfirmedReplacementRevoked;
    private completeRemoteLinkAndPrompt;
    private applyRemotePromptResult;
    /**
     * Target-side dispatcher used by the existing authenticated loopback control
     * endpoint. It accepts only the three restricted Session actions.
     * @param request - action and bounded input payload.
     * @returns operation-specific structured result.
     */
    handleControlRequest(request: RemoteSessionControlRequest): Promise<unknown>;
    private withTargetLock;
    private targetReport;
    private handleTargetCreate;
}
