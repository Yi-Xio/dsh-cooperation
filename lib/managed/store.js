import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isPlainObject, isSafeIdentifier } from '../shared/validation.js';
import { MANAGED_STATE_VERSION, } from './types.js';
const MANAGED_FILE = 'managed.json';
function isPort(value, allowZero) {
    return typeof value === 'number' && Number.isInteger(value) && value <= 65535
        && (allowZero ? value >= 0 : value > 0);
}
function isNodeId(value) {
    return value.startsWith('rc-') && isSafeIdentifier(value);
}
function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every(key => allowed.includes(key));
}
/**
 * Fresh installation identity and control secret. Neither value is user-facing
 * configuration; both are generated once and then reused from private state.
 * @returns initial managed state with an allocated (not yet bound) listener port.
 */
export function createManagedState() {
    return {
        version: MANAGED_STATE_VERSION,
        nodeId: `rc-${randomBytes(8).toString('hex')}`,
        controlSecret: randomBytes(32).toString('base64url'),
        listenerPort: 0,
        links: [],
        peers: {},
    };
}
/**
 * Validate a persisted managed-state document strictly.
 * @param value - parsed untrusted JSON.
 * @returns normalized state.
 */
export function validateManagedState(value) {
    if (!isPlainObject(value))
        throw new Error('managed collaboration state must be an object');
    if (!hasOnlyKeys(value, ['version', 'nodeId', 'controlSecret', 'listenerPort', 'controlPort', 'links', 'peers'])) {
        throw new Error('managed collaboration state is invalid');
    }
    if (value.version !== MANAGED_STATE_VERSION)
        throw new Error('managed collaboration state version is not supported');
    if (typeof value.nodeId !== 'string' || !isNodeId(value.nodeId)) {
        throw new Error('managed collaboration node id is invalid');
    }
    if (typeof value.controlSecret !== 'string' || value.controlSecret.length < 32) {
        throw new Error('managed collaboration control secret is invalid');
    }
    if (!isPort(value.listenerPort, false))
        throw new Error('managed collaboration listener port is invalid');
    if (value.controlPort !== undefined && !isPort(value.controlPort, false)) {
        throw new Error('managed collaboration control port is invalid');
    }
    if (!Array.isArray(value.links) || !isPlainObject(value.peers)) {
        throw new Error('managed Session communication state is invalid');
    }
    const links = value.links.map((item, index) => {
        if (!isPlainObject(item))
            throw new Error(`managed link ${index} is invalid`);
        if (!hasOnlyKeys(item, ['id', 'local', 'remote', 'allowResume'])) {
            throw new Error(`managed link ${index} is invalid`);
        }
        const { id, local, remote, allowResume } = item;
        if (typeof id !== 'string' || !isSafeIdentifier(id) || typeof allowResume !== 'boolean') {
            throw new Error(`managed link ${index} is invalid`);
        }
        for (const participant of [local, remote]) {
            if (!isPlainObject(participant) || typeof participant.nodeId !== 'string'
                || !isSafeIdentifier(participant.nodeId) || typeof participant.sessionId !== 'string'
                || !isSafeIdentifier(participant.sessionId)
                || !hasOnlyKeys(participant, ['nodeId', 'sessionId'])) {
                throw new Error(`managed link ${index} has an invalid endpoint`);
            }
        }
        if (!isPlainObject(local) || !isPlainObject(remote)) {
            throw new Error(`managed link ${index} has an invalid endpoint`);
        }
        if (local.nodeId !== value.nodeId || remote.nodeId === value.nodeId) {
            throw new Error(`managed link ${index} must connect this node with another node`);
        }
        return {
            id,
            local: { nodeId: local.nodeId, sessionId: local.sessionId },
            remote: { nodeId: remote.nodeId, sessionId: remote.sessionId },
            allowResume,
        };
    });
    const peers = {};
    for (const [peerId, peer] of Object.entries(value.peers)) {
        if (!isSafeIdentifier(peerId) || !isPlainObject(peer) || !isPort(peer.connectPort, false)) {
            throw new Error(`managed peer "${peerId}" is invalid`);
        }
        if (!hasOnlyKeys(peer, ['connectPort', 'tunnel'])) {
            throw new Error(`managed peer "${peerId}" is invalid`);
        }
        const normalized = { connectPort: peer.connectPort };
        if (peer.tunnel !== undefined) {
            if (!isPlainObject(peer.tunnel) || !hasOnlyKeys(peer.tunnel, ['host', 'remoteListenerPort', 'remoteForwardPort'])) {
                throw new Error(`managed tunnel for peer "${peerId}" is invalid`);
            }
            const { host, remoteListenerPort, remoteForwardPort } = peer.tunnel;
            if (typeof host !== 'string' || host.length === 0 || host.length > 255 || /\s/.test(host)
                || !isPort(remoteListenerPort, false) || !isPort(remoteForwardPort, false)) {
                throw new Error(`managed tunnel for peer "${peerId}" is invalid`);
            }
            normalized.tunnel = { host, remoteListenerPort, remoteForwardPort };
        }
        peers[peerId] = normalized;
    }
    return {
        version: MANAGED_STATE_VERSION,
        nodeId: value.nodeId,
        controlSecret: value.controlSecret,
        listenerPort: value.listenerPort,
        ...(value.controlPort === undefined ? {} : { controlPort: value.controlPort }),
        links,
        peers,
    };
}
/**
 * Private JSON state under `stateDir/managed.json`, written atomically.
 */
export class ManagedStateStore {
    stateDir;
    /** @param stateDir - absolute private plugin state directory. */
    constructor(stateDir) {
        this.stateDir = stateDir;
    }
    get file() {
        return join(this.stateDir, MANAGED_FILE);
    }
    /**
     * Load existing managed state, or return undefined for a fresh installation.
     * @returns validated state or undefined when no file exists.
     */
    async load() {
        let text;
        try {
            text = await readFile(this.file, 'utf8');
        }
        catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
                return undefined;
            throw new Error('could not read managed collaboration state');
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            throw new Error('managed collaboration state is not valid JSON');
        }
        return validateManagedState(parsed);
    }
    /**
     * Atomically replace managed state using private directory and file modes.
     * @param state - complete validated state.
     */
    async save(state, createDirectory = true) {
        const normalized = validateManagedState(state);
        if (createDirectory)
            await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
        const temp = join(this.stateDir, `.managed-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
        let wrote = false;
        try {
            const handle = await open(temp, 'w', 0o600);
            wrote = true;
            try {
                await handle.writeFile(JSON.stringify(normalized));
                await handle.sync();
            }
            finally {
                await handle.close();
            }
            await rename(temp, this.file);
            wrote = false;
            if (process.platform !== 'win32') {
                try {
                    const dir = await open(this.stateDir, 'r');
                    try {
                        await dir.sync();
                    }
                    finally {
                        await dir.close();
                    }
                }
                catch {
                    // The atomic rename already committed the replacement; failure to
                    // fsync the directory only weakens crash durability.
                }
            }
        }
        catch {
            if (wrote)
                await unlink(temp).catch(() => { });
            throw new Error('could not write managed collaboration state');
        }
    }
}
//# sourceMappingURL=store.js.map