/** Public and persisted vocabulary for plug-in Session inspection, creation, and renaming. */
/** How the caller reached the target Host. */
export type ControlVia = 'local' | 'remote';
/** Availability of one optional snapshot field. */
export type FieldAvailability = 'present' | 'absent' | 'unavailable';
/** One whitelisted todo entry. */
export interface TodoSnapshotItem {
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
}
/** One whitelisted goal view. */
export interface GoalSnapshot {
    id?: string;
    objective: string;
    phase: string;
    revision?: number;
    max_goal_rounds?: number;
    rounds_started?: number;
    blocked_code?: string;
    blocked_message?: string;
}
/** Bounded pending-input counts; null counts mean an unloaded target cannot report its queue. */
export interface QueueSnapshot {
    readable: boolean;
    queued: number | null;
    steering: number | null;
    context: number | null;
    total: number | null;
}
/** One passive observation of an ordinary Session on its own Host. */
export interface SessionSnapshot {
    via: ControlVia;
    node_id: string;
    host?: string;
    session_id: string;
    observed_at: string;
    cursor: number | null;
    loaded: boolean;
    activity: 'running' | 'loaded_idle' | 'unloaded';
    running: boolean;
    pending_input: ('approval' | 'question' | 'other')[];
    queue: QueueSnapshot;
    cwd: string | null;
    agent_preset: string | null;
    projections: {
        availability: 'sequenced' | 'migration_required' | 'unavailable';
        as_of_seq?: number;
    };
    title: {
        availability: FieldAvailability;
        value?: string;
    };
    todos: {
        availability: FieldAvailability;
        items?: TodoSnapshotItem[];
        truncated?: boolean;
    };
    goal: {
        availability: FieldAvailability;
        value?: GoalSnapshot;
        truncated?: boolean;
    };
    meaning: string;
}
/** One operation stage reported to the caller. */
export type StageStatus = 'not_requested' | 'not_run' | 'not_applicable' | 'pending' | 'succeeded' | 'accepted' | 'rejected' | 'unknown';
/** Bounded stage outcome; only fields relevant to that stage are present. */
export interface StageReport {
    status: StageStatus;
    code?: string;
    message?: string;
    title?: string;
    seq?: number;
    link_id?: string;
    message_id?: string;
}
/** Result of creating one ordinary Session and optionally naming and prompting it. */
export interface CreateReport {
    operation_id: string;
    via: ControlVia;
    host?: string;
    requester: {
        node_id: string;
        session_id: string;
    };
    target?: {
        node_id: string;
        session_id: string;
        cwd: string | null;
        agent_preset: string | null;
    };
    stages: {
        create: StageReport;
        title: StageReport;
        link: StageReport;
        prompt: StageReport;
    };
}
/** Result of renaming a Session through its own Host. */
export interface RenameReport {
    via: ControlVia;
    host?: string;
    node_id: string;
    session_id: string;
    title: string;
    seq: number;
}
/** Request for the local or remote inspect operation. */
export interface InspectInput {
    sessionId: string;
    host?: string;
    signal: AbortSignal;
}
/** Request for the local or remote rename operation. */
export interface RenameInput {
    title: string;
    sessionId: string;
    host?: string;
    signal: AbortSignal;
}
/** Request for one idempotent create operation. */
export interface CreateInput {
    operationId?: string;
    prompt?: string;
    title?: string;
    host?: string;
    /** True when the caller supplied request fields in addition to an operation reference. */
    hasRequestFields: boolean;
    requesterSessionId: string;
    signal: AbortSignal;
}
/** Target-side request relayed over SSH; it never carries the initial prompt body. */
export interface RemoteCreatePayload {
    operationId: string;
    requesterNodeId: string;
    requesterSessionId: string;
    fingerprint: string;
    plannedSessionId: string;
    title?: string;
}
/** Actions accepted by the loopback control endpoint in addition to invite/remove. */
export interface RemoteInspectRequest {
    action: 'inspect';
    request: {
        sessionId: string;
    };
}
/** Remote rename request. */
export interface RemoteRenameRequest {
    action: 'rename';
    request: {
        sessionId: string;
        title: string;
    };
}
/** Remote create request. */
export interface RemoteCreateRequest {
    action: 'create';
    request: RemoteCreatePayload;
}
/** One restricted Session-control action relayed through the existing SSH helper. */
export type RemoteSessionControlRequest = RemoteInspectRequest | RemoteRenameRequest | RemoteCreateRequest;
/** Persisted target-side creation result for one requester operation. */
export interface TargetCreationRecord {
    requesterNodeId: string;
    requesterSessionId: string;
    operationId: string;
    fingerprint: string;
    plannedSessionId: string;
    createdAt: string;
    updatedAt: string;
    createState: 'pending' | 'succeeded' | 'rejected' | 'unknown';
    createCode?: string;
    createMessage?: string;
    sessionId?: string;
    cwd?: string | null;
    agentPreset?: string | null;
    titleRequested: boolean;
    titleState: 'not_requested' | 'pending' | 'succeeded' | 'rejected' | 'unknown';
    titleResult?: StageReport;
}
/** One persisted initiator-side create operation. It never stores the prompt body. */
export interface OutboundOperationRecord {
    operationId: string;
    requesterNodeId: string;
    requesterSessionId: string;
    host: string | null;
    fingerprint: string;
    plannedSessionId: string;
    promptRequested: boolean;
    titleRequested: boolean;
    createdAt: string;
    updatedAt: string;
    create: StageReport;
    title: StageReport;
    link: StageReport;
    prompt: StageReport;
    target?: {
        nodeId: string;
        sessionId: string;
        cwd: string | null;
        agentPreset: string | null;
    };
    linkId?: string;
    promptMessageId?: string;
}
/** Versioned private state stored outside managed/message records. */
export interface ControlState {
    version: 1;
    operations: Record<string, OutboundOperationRecord>;
    creations: Record<string, TargetCreationRecord>;
    /** Explicit link removals retained across restarts for control recovery. */
    revokedLinks: Record<string, RevokedLinkRecord>;
}
/** Durable evidence that one local link id was explicitly removed. */
export interface RevokedLinkRecord {
    localSessionId: string;
    retiredAt: string;
}
/** Result returned by the target Host for one create request. */
export interface TargetCreateResult {
    node_id: string;
    session_id?: string;
    cwd?: string | null;
    agent_preset?: string | null;
    create: StageReport;
    title: StageReport;
}
