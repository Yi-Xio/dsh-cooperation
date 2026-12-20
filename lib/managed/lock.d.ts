/** Test-only seam for pausing after a dead owner is observed. */
export interface ManagedInstanceLockOptions {
    /** Internal hook used to exercise concurrent stale-lock recovery. */
    beforeReclaim?: () => Promise<void>;
}
/**
 * Exclusive, crash-aware ownership of one plugin private state directory.
 * A dead owner's lock is reclaimed only while holding a short-lived reclaim
 * gate, and the owner is re-observed inside that gate. An incomplete or
 * unreadable lock fails closed and requires explicit operator cleanup.
 */
export declare class ManagedInstanceLock {
    private readonly directory;
    private readonly token;
    private released;
    private constructor();
    /**
     * Acquire exclusive ownership for this process.
     * @param stateDir - plugin private state directory.
     * @param options - internal test hooks.
     */
    static acquire(stateDir: string, options?: ManagedInstanceLockOptions): Promise<ManagedInstanceLock>;
    /** Release only the lock owned by this instance. */
    release(): Promise<void>;
}
