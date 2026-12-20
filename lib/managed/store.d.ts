import { type ManagedState } from './types.js';
/**
 * Fresh installation identity and control secret. Neither value is user-facing
 * configuration; both are generated once and then reused from private state.
 * @returns initial managed state with an allocated (not yet bound) listener port.
 */
export declare function createManagedState(): ManagedState;
/**
 * Validate a persisted managed-state document strictly.
 * @param value - parsed untrusted JSON.
 * @returns normalized state.
 */
export declare function validateManagedState(value: unknown): ManagedState;
/**
 * Private JSON state under `stateDir/managed.json`, written atomically.
 */
export declare class ManagedStateStore {
    private readonly stateDir;
    /** @param stateDir - absolute private plugin state directory. */
    constructor(stateDir: string);
    private get file();
    /**
     * Load existing managed state, or return undefined for a fresh installation.
     * @returns validated state or undefined when no file exists.
     */
    load(): Promise<ManagedState | undefined>;
    /**
     * Atomically replace managed state using private directory and file modes.
     * @param state - complete validated state.
     */
    save(state: ManagedState, createDirectory?: boolean): Promise<void>;
}
