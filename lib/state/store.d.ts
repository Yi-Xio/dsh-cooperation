import { type CollaborationState } from './types.js';
/** Retention and clock controls for the repository. */
export interface StateRepositoryOptions {
    /** Clock used for recovery and retention timestamps. */
    now?: () => Date;
    /** Days to retain terminal records. */
    retentionDays?: number;
}
/** Durable storage abstraction used by the runtime and tests. */
export interface StateStore {
    load(): Promise<CollaborationState>;
    save(state: CollaborationState): Promise<void>;
}
/** In-memory store for tests and dry runs. */
export declare class MemoryStateStore implements StateStore {
    private state;
    /** @param initial - optional starting state. */
    constructor(initial?: CollaborationState);
    /** Return a copy of the current state. */
    load(): Promise<CollaborationState>;
    /** Replace the current state. */
    save(state: CollaborationState): Promise<void>;
}
/**
 * JSON state file with private permissions and atomic replacement.
 * DSH Session persistence and SQLite are deliberately not touched.
 */
export declare class JsonStateStore implements StateStore {
    private readonly stateDir;
    /** @param stateDir - absolute directory holding `state.json`. */
    constructor(stateDir: string);
    private get file();
    /** Load the file, or return empty state when it does not exist. */
    load(): Promise<CollaborationState>;
    /** Atomically replace the state file with mode 0600. */
    save(state: CollaborationState): Promise<void>;
}
/**
 * Serialize state mutations behind one write queue, updating memory only after durability succeeds.
 */
export declare class StateRepository {
    private readonly store;
    private state;
    private queue;
    private readonly now;
    private readonly retentionDays;
    /**
     * @param store - backing file or memory store.
     * @param state - validated initial state.
     * @param options - clock and retention controls.
     */
    constructor(store: StateStore, state: CollaborationState, options?: StateRepositoryOptions);
    /**
     * Load state, converting interrupted deliveries to explicit unknown results.
     * @param store - backing store.
     * @param options - clock and retention controls.
     * @returns a repository ready for runtime use.
     */
    static open(store: StateStore, options?: StateRepositoryOptions): Promise<StateRepository>;
    /** Return an isolated copy of the latest committed state. */
    snapshot(): CollaborationState;
    /**
     * Apply one synchronous mutation and commit it before updating memory.
     * @param mutate - mutation operating on an isolated draft.
     * @returns after the state is durable and visible to readers.
     */
    update(mutate: (draft: CollaborationState) => void): Promise<void>;
}
