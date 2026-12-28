import type { ControlState } from './types.js';
/** Bound the durable explicit-removal ledger carried with control state. */
export declare const MAX_REVOKED_LINKS = 4096;
/**
 * Build the target-side key for one requester operation.
 * @param requesterNodeId - authenticated requester node identity.
 * @param operationId - source operation identity.
 * @returns private state key.
 */
export declare function creationKey(requesterNodeId: string, operationId: string): string;
/**
 * Validate a parsed private control document strictly.
 * @param value - untrusted parsed JSON.
 * @returns normalized state.
 */
export declare function validateControlState(value: unknown): ControlState;
/**
 * Serialized, atomically replaced private control state. Target creation
 * mappings are retained as an idempotence ledger; only completed source
 * operations age out.
 */
export declare class ControlRepository {
    private readonly stateDir;
    private state;
    private readonly retentionDays;
    private readonly now;
    private queue;
    private constructor();
    /**
     * Open or initialize private control state.
     * @param stateDir - plugin private state directory.
     * @param options - terminal source-operation retention and clock.
     * @returns repository ready for serialized updates.
     */
    static open(stateDir: string, options?: {
        retentionDays?: number;
        now?: () => Date;
    }): Promise<ControlRepository>;
    /** Return an isolated copy of the latest durable state. */
    snapshot(): ControlState;
    /**
     * Apply one synchronous mutation and durably commit it before exposing it.
     * @param mutate - mutation over an isolated draft.
     * @returns completion after atomic replacement.
     */
    update(mutate: (draft: ControlState) => void): Promise<void>;
}
