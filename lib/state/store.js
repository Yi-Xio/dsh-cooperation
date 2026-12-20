import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, } from 'node:fs/promises';
import { join } from 'node:path';
import { emptyState, } from './types.js';
import { validateState } from './validate.js';
/** In-memory store for tests and dry runs. */
export class MemoryStateStore {
    state = emptyState();
    /** @param initial - optional starting state. */
    constructor(initial) {
        if (initial !== undefined)
            this.state = structuredClone(initial);
    }
    /** Return a copy of the current state. */
    async load() {
        return structuredClone(this.state);
    }
    /** Replace the current state. */
    async save(state) {
        this.state = structuredClone(state);
    }
}
/**
 * JSON state file with private permissions and atomic replacement.
 * DSH Session persistence and SQLite are deliberately not touched.
 */
export class JsonStateStore {
    stateDir;
    /** @param stateDir - absolute directory holding `state.json`. */
    constructor(stateDir) {
        this.stateDir = stateDir;
    }
    get file() {
        return join(this.stateDir, 'state.json');
    }
    /** Load the file, or return empty state when it does not exist. */
    async load() {
        let text;
        try {
            text = await readFile(this.file, 'utf8');
        }
        catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
                return emptyState();
            throw new Error('could not read collaboration state');
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            throw new Error('collaboration state is not valid JSON');
        }
        return validateState(parsed);
    }
    /** Atomically replace the state file with mode 0600. */
    async save(state) {
        await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
        const temp = join(this.stateDir, `.state-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
        let wroteTemp = false;
        try {
            const handle = await open(temp, 'w', 0o600);
            wroteTemp = true;
            try {
                await handle.writeFile(JSON.stringify(state));
                await handle.sync();
            }
            finally {
                await handle.close();
            }
            await rename(temp, this.file);
            wroteTemp = false;
            if (process.platform !== 'win32') {
                try {
                    const dirHandle = await open(this.stateDir, 'r');
                    try {
                        await dirHandle.sync();
                    }
                    finally {
                        await dirHandle.close();
                    }
                }
                catch {
                    // The rename already committed the replacement. Directory fsync is
                    // best-effort durability hardening, not a reason to pretend the
                    // visible on-disk state was not updated.
                }
            }
        }
        catch {
            if (wroteTemp) {
                await unlink(temp).catch(() => { });
            }
            throw new Error('could not write collaboration state');
        }
    }
}
/**
 * Serialize state mutations behind one write queue, updating memory only after durability succeeds.
 */
export class StateRepository {
    store;
    state;
    queue = Promise.resolve();
    now;
    retentionDays;
    /**
     * @param store - backing file or memory store.
     * @param state - validated initial state.
     * @param options - clock and retention controls.
     */
    constructor(store, state, options = {}) {
        this.store = store;
        this.state = state;
        this.now = options.now ?? (() => new Date());
        this.retentionDays = options.retentionDays;
    }
    /**
     * Load state, converting interrupted deliveries to explicit unknown results.
     * @param store - backing store.
     * @param options - clock and retention controls.
     * @returns a repository ready for runtime use.
     */
    static async open(store, options = {}) {
        const now = options.now ?? (() => new Date());
        const loaded = await store.load();
        let changed = false;
        const timestamp = now().toISOString();
        for (const record of Object.values(loaded.outbox)) {
            if (record.state === 'sending') {
                record.state = 'unknown';
                record.updatedAt = timestamp;
                record.error = { code: 'INTERRUPTED', message: 'delivery outcome is unknown after restart' };
                changed = true;
            }
        }
        for (const record of Object.values(loaded.inbox)) {
            if (record.state === 'delivering') {
                record.state = 'unknown';
                record.updatedAt = timestamp;
                record.error = { code: 'INTERRUPTED', message: 'delivery outcome is unknown after restart' };
                changed = true;
            }
        }
        const retentionDays = options.retentionDays;
        if (retentionDays !== undefined) {
            changed = pruneTerminal(loaded, now(), retentionDays) || changed;
        }
        if (changed)
            await store.save(loaded);
        return new StateRepository(store, loaded, options);
    }
    /** Return an isolated copy of the latest committed state. */
    snapshot() {
        return structuredClone(this.state);
    }
    /**
     * Apply one synchronous mutation and commit it before updating memory.
     * @param mutate - mutation operating on an isolated draft.
     * @returns after the state is durable and visible to readers.
     */
    update(mutate) {
        const run = this.queue.then(async () => {
            const draft = structuredClone(this.state);
            mutate(draft);
            if (this.retentionDays !== undefined)
                pruneTerminal(draft, this.now(), this.retentionDays);
            await this.store.save(draft);
            this.state = draft;
        });
        this.queue = run.catch(() => { });
        return run;
    }
}
function pruneTerminal(state, now, retentionDays) {
    const cutoff = now.getTime() - retentionDays * 86_400_000;
    let changed = false;
    for (const [key, record] of Object.entries(state.outbox)) {
        if ((record.state === 'accepted' || record.state === 'rejected') && Date.parse(record.updatedAt) < cutoff) {
            delete state.outbox[key];
            changed = true;
        }
    }
    for (const [key, record] of Object.entries(state.inbox)) {
        if (record.state === 'delivered' && Date.parse(record.updatedAt) < cutoff) {
            delete state.inbox[key];
            changed = true;
        }
    }
    return changed;
}
//# sourceMappingURL=store.js.map