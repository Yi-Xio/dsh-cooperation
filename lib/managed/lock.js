import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
function isOwner(value) {
    return value !== null && typeof value === 'object'
        && value.version === 1
        && Number.isInteger(value.pid)
        && typeof value.token === 'string';
}
function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
    }
}
function errorCode(error) {
    return error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
}
/**
 * Exclusive, crash-aware ownership of one plugin private state directory.
 * A dead owner's lock is reclaimed only while holding a short-lived reclaim
 * gate, and the owner is re-observed inside that gate. An incomplete or
 * unreadable lock fails closed and requires explicit operator cleanup.
 */
export class ManagedInstanceLock {
    directory;
    token;
    released = false;
    constructor(directory, token) {
        this.directory = directory;
        this.token = token;
    }
    /**
     * Acquire exclusive ownership for this process.
     * @param stateDir - plugin private state directory.
     * @param options - internal test hooks.
     */
    static async acquire(stateDir, options = {}) {
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        const directory = join(stateDir, 'instance.lock');
        const reclaimDirectory = join(stateDir, 'instance.lock.reclaim');
        const token = randomBytes(16).toString('hex');
        for (let attempt = 0; attempt < 6; attempt += 1) {
            try {
                await mkdir(directory, { mode: 0o700 });
            }
            catch (error) {
                if (errorCode(error) !== 'EEXIST') {
                    throw new Error('could not acquire collaboration instance lock');
                }
                const observed = await observeOwner(directory);
                if (observed.kind === 'gone')
                    continue;
                if (observed.kind === 'live') {
                    throw new Error(`collaboration private state is already in use by process ${observed.pid}`);
                }
                if (observed.kind === 'unreadable') {
                    throw new Error('collaboration private state has an incomplete or unreadable instance lock; '
                        + `if no collaboration plugin is running, remove "${directory}" manually`);
                }
                await options.beforeReclaim?.();
                const deadline = Date.now() + 1000;
                let gateHeld = false;
                while (!gateHeld) {
                    try {
                        await mkdir(reclaimDirectory, { mode: 0o700 });
                        gateHeld = true;
                    }
                    catch (gateError) {
                        if (errorCode(gateError) !== 'EEXIST') {
                            throw new Error('could not acquire collaboration instance lock');
                        }
                        if (Date.now() >= deadline) {
                            throw new Error('collaboration instance lock recovery is busy or was interrupted; '
                                + `if no collaboration plugin is running, remove "${reclaimDirectory}" and "${directory}" manually`);
                        }
                        await delay(25);
                    }
                }
                try {
                    const current = await observeOwner(directory);
                    if (current.kind === 'gone')
                        continue;
                    if (current.kind === 'live') {
                        throw new Error(`collaboration private state is already in use by process ${current.pid}`);
                    }
                    if (current.kind === 'unreadable') {
                        throw new Error('collaboration private state has an incomplete or unreadable instance lock; '
                            + `if no collaboration plugin is running, remove "${directory}" manually`);
                    }
                    await rm(directory, { recursive: true, force: true });
                }
                finally {
                    await rm(reclaimDirectory, { recursive: true, force: true }).catch(() => { });
                }
                continue;
            }
            const owner = { version: 1, pid: process.pid, token, startedAt: new Date().toISOString() };
            try {
                await writeFile(join(directory, 'owner.json'), JSON.stringify(owner), { encoding: 'utf8', mode: 0o600 });
            }
            catch {
                await rm(directory, { recursive: true, force: true }).catch(() => { });
                throw new Error('could not write collaboration instance lock');
            }
            return new ManagedInstanceLock(directory, token);
        }
        throw new Error('could not reclaim collaboration instance lock');
    }
    /** Release only the lock owned by this instance. */
    async release() {
        if (this.released)
            return;
        this.released = true;
        try {
            const owner = JSON.parse(await readFile(join(this.directory, 'owner.json'), 'utf8'));
            if (!isOwner(owner) || owner.token !== this.token)
                return;
            await rm(this.directory, { recursive: true, force: true });
        }
        catch {
            // Another process may already have reclaimed a dead owner; never remove its directory.
        }
    }
}
async function observeOwner(directory) {
    for (let readAttempt = 0; readAttempt < 2; readAttempt += 1) {
        let text;
        try {
            text = await readFile(join(directory, 'owner.json'), 'utf8');
        }
        catch (error) {
            if (errorCode(error) === 'ENOENT') {
                try {
                    await stat(directory);
                }
                catch (statError) {
                    if (errorCode(statError) === 'ENOENT')
                        return { kind: 'gone' };
                    return { kind: 'unreadable' };
                }
                // A concurrent starter may have created the directory and not yet
                // written its owner document. Give it one short chance before treating
                // the lock as an incomplete/lost-interrupted lock.
                if (readAttempt === 0) {
                    await delay(30);
                    continue;
                }
                return { kind: 'unreadable' };
            }
            return { kind: 'unreadable' };
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            if (readAttempt === 0) {
                await delay(30);
                continue;
            }
            return { kind: 'unreadable' };
        }
        if (!isOwner(parsed)) {
            if (readAttempt === 0) {
                await delay(30);
                continue;
            }
            return { kind: 'unreadable' };
        }
        return pidAlive(parsed.pid)
            ? { kind: 'live', pid: parsed.pid }
            : { kind: 'dead', pid: parsed.pid };
    }
    return { kind: 'unreadable' };
}
//# sourceMappingURL=lock.js.map