import { randomBytes, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { credentialKey } from '@deepseek-ai/dsh-credentials';
import { resolveRuntimeConfig, } from '../config.js';
import { CollaborationRuntime } from '../runtime/collaboration.js';
import { CollaborationError } from '../runtime/errors.js';
import { DshSessionGateway } from '../session/dsh-gateway.js';
import { isPlainObject, isSafeIdentifier, sanitizeMessage } from '../shared/validation.js';
import { JsonStateStore, StateRepository } from '../state/store.js';
import { TransportManager } from '../transport/manager.js';
import { relayInvite, relayRemove } from './remote.js';
import { publishLocator, withdrawLocator } from './locator.js';
import { ManagedInstanceLock } from './lock.js';
import { createManagedState, ManagedStateStore } from './store.js';
import { ManagedTunnelManager } from './tunnel.js';
const CREDENTIAL_SCOPE = 'dsh-cooperation';
const MIN_TOKEN_BYTES = 16;
const MAX_CONTROL_BYTES = 262_144;
function fail(code, message) {
    throw new CollaborationError(message, code);
}
function validPort(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}
async function freeLoopbackPort() {
    const server = createServer();
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
        });
        const address = server.address();
        if (address === null || typeof address === 'string')
            throw new Error('no loopback TCP address');
        return address.port;
    }
    finally {
        await new Promise(resolve => server.close(() => resolve()));
    }
}
function tokenRecordKey(peerId) {
    return credentialKey(CREDENTIAL_SCOPE, peerId);
}
function validateInvite(value) {
    if (!isPlainObject(value))
        fail('INVALID_INVITE', 'pairing request is invalid');
    const { action, linkId, requesterNodeId, requesterSessionId, targetSession, allowResume } = value;
    if (action !== 'invite' || typeof linkId !== 'string' || !isSafeIdentifier(linkId)
        || typeof requesterNodeId !== 'string' || !isSafeIdentifier(requesterNodeId)
        || typeof requesterSessionId !== 'string' || !isSafeIdentifier(requesterSessionId)
        || typeof targetSession !== 'string' || targetSession.trim().length === 0 || targetSession.length > 256
        || typeof allowResume !== 'boolean') {
        fail('INVALID_INVITE', 'pairing request is invalid');
    }
    return {
        action: 'invite',
        linkId,
        requesterNodeId,
        requesterSessionId,
        targetSession,
        allowResume,
    };
}
function secretsEqual(expected, candidate) {
    if (typeof candidate !== 'string')
        return false;
    const left = Buffer.from(expected, 'utf8');
    const right = Buffer.from(candidate, 'utf8');
    return left.length === right.length && timingSafeEqual(left, right);
}
/**
 * Product-level automatic Session communication manager. It owns the persistent
 * node identity, generic Session links, private per-peer credentials, loopback
 * control endpoint, and supervised SSH forwarding children. Existing
 * {@link CollaborationRuntime} still owns link authorization and text delivery.
 */
export class ManagedCollaboration {
    ctx;
    stateDir;
    baseConfig;
    logger;
    sshCommand;
    remoteStateDir;
    locatorDir;
    remoteLocatorDir;
    store;
    lifecycle = new AbortController();
    repository;
    runtime;
    tunnels;
    control;
    controlSockets = new Set();
    state;
    operation = Promise.resolve();
    outboundQueue = Promise.resolve();
    startPromise;
    stopPromise;
    lock;
    locatorPublished = false;
    pendingPairings = 0;
    stopping = false;
    retiredLinkIds = new Set();
    linkPredecessors = new Map();
    linkRemovalObserver;
    sessionControlHandler;
    /**
     * @param options - plugin context, private state directory, defaults, and logger.
     */
    constructor(options) {
        this.ctx = options.ctx;
        this.stateDir = options.stateDir;
        this.baseConfig = options.baseConfig;
        this.logger = options.logger;
        this.sshCommand = options.sshCommand;
        this.remoteStateDir = options.remoteStateDir;
        this.locatorDir = options.locatorDir ?? join(homedir(), '.dsh', 'dsh-cooperation');
        this.remoteLocatorDir = options.remoteLocatorDir;
        this.store = new ManagedStateStore(this.stateDir);
    }
    /**
     * Attach the restricted Session-control domain handler before startup binds
     * the loopback control endpoint. The manager keeps authentication, relay,
     * and lifecycle only; business behavior remains in that domain.
     * @param handler - target-side request handler.
     */
    setSessionControlHandler(handler) {
        this.sessionControlHandler = handler;
    }
    /** Current authenticated node identity, available after state loading. */
    get nodeId() {
        if (this.state === undefined || this.stopping)
            fail('NOT_RUNNING', 'collaboration manager is not available');
        return this.state.nodeId;
    }
    /**
     * Check whether this Node still has one locally-visible link.
     * @param linkId - link identity recorded by the caller.
     * @param localSessionId - calling local Session identity.
     * @returns whether the link is still registered for that local Session.
     */
    hasLocalLink(linkId, localSessionId) {
        return this.state?.links.some(link => link.id === linkId && link.local.sessionId === localSessionId) ?? false;
    }
    /**
     * Find the locally registered link between two explicitly named Sessions.
     * Used by Session control to recover whether an automatic link was ever
     * committed, even when the SSH tunnel was not ready or the caller crashed.
     * @param localSessionId - local ordinary Session endpoint.
     * @param remoteSessionId - remote ordinary Session endpoint.
     * @param remoteNodeId - remote node that owns the target endpoint.
     * @returns the registered local link id, or undefined when no such link remains.
     */
    localLinkId(localSessionId, remoteSessionId, remoteNodeId) {
        if (this.state === undefined || this.stopping)
            return undefined;
        return this.state.links.find(link => link.local.sessionId === localSessionId
            && link.remote.sessionId === remoteSessionId && link.remote.nodeId === remoteNodeId)?.id;
    }
    /**
     * Return whether this activation explicitly retired one local link. Control
     * recovery uses this in addition to the live ledger so a removal racing a
     * connect retry cannot be mistaken for a never-established link.
     * @param linkId - link identity previously observed by the caller.
     * @returns whether the local link was removed during this activation.
     */
    wasLocalLinkRemoved(linkId) {
        return this.retiredLinkIds.has(linkId);
    }
    /**
     * Observe explicit local link removals so the owning control domain can
     * persist the evidence before an operation attempts recovery.
     * @param observer - synchronous or asynchronous revocation recorder.
     */
    setLinkRemovalObserver(observer) {
        this.linkRemovalObserver = observer;
    }
    rememberLinkReplacement(previousLinkId, replacementLinkId) {
        if (previousLinkId === replacementLinkId)
            return;
        this.linkPredecessors.delete(replacementLinkId);
        this.linkPredecessors.set(replacementLinkId, previousLinkId);
        while (this.linkPredecessors.size > 4096) {
            const oldest = this.linkPredecessors.keys().next().value;
            if (oldest === undefined)
                break;
            this.linkPredecessors.delete(oldest);
        }
    }
    supersededLinkIds(linkId) {
        const superseded = [];
        const seen = new Set([linkId]);
        let previous = this.linkPredecessors.get(linkId);
        while (previous !== undefined && !seen.has(previous)) {
            superseded.push(previous);
            seen.add(previous);
            previous = this.linkPredecessors.get(previous);
        }
        return superseded;
    }
    rememberRetiredLink(linkId) {
        this.retiredLinkIds.delete(linkId);
        this.retiredLinkIds.add(linkId);
        if (this.retiredLinkIds.size > 4096) {
            const oldest = this.retiredLinkIds.values().next().value;
            if (oldest !== undefined)
                this.retiredLinkIds.delete(oldest);
        }
    }
    async notifyLinkRemoval(linkId, localSessionId, supersededLinkIds) {
        try {
            await this.linkRemovalObserver?.(linkId, localSessionId, supersededLinkIds);
        }
        catch {
            this.logger.warn(`dsh-cooperation: could not persist explicit removal of link "${linkId}" for control recovery`);
        }
    }
    /** Load/generate identity, bind loopback endpoints, and restore automatic tunnels. */
    async start() {
        if (this.startPromise !== undefined)
            return this.startPromise;
        this.startPromise = this.doStart();
        return this.startPromise;
    }
    async doStart() {
        if (this.stopping)
            fail('NOT_RUNNING', 'collaboration manager stopped before it started');
        this.lock = await ManagedInstanceLock.acquire(this.stateDir);
        let state;
        try {
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
            const loaded = await this.store.load();
            state = loaded ?? createManagedState();
            // The control endpoint is ephemeral per activation. Retire any secret
            // left by a previous run before a new port is bound, so a process that
            // later acquires an old loopback port cannot replay it against this run.
            state.controlSecret = randomBytes(32).toString('base64url');
            delete state.controlPort;
            if (loaded === undefined)
                state.listenerPort = await freeLoopbackPort();
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
            this.state = state;
            this.repository = await StateRepository.open(new JsonStateStore(this.stateDir), {
                retentionDays: this.baseConfig.stateRetentionDays,
            });
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
            this.tunnels = new ManagedTunnelManager(this.logger);
            if (loaded === undefined)
                await this.store.save(state);
            await this.installRuntime(state);
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
            state.controlPort = await this.startControlServer(state.controlSecret);
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
            await this.store.save(state);
            await publishLocator(this.locatorDir, this.stateDir);
            this.locatorPublished = true;
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
            for (const [peerId, peer] of Object.entries(state.peers)) {
                if (this.stopping)
                    fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
                if (peer.tunnel === undefined)
                    continue;
                try {
                    await this.tunnels.ensure({
                        peerId,
                        host: peer.tunnel.host,
                        localListenerPort: state.listenerPort,
                        localForwardPort: peer.connectPort,
                        remoteListenerPort: peer.tunnel.remoteListenerPort,
                        remoteForwardPort: peer.tunnel.remoteForwardPort,
                        ...(this.sshCommand === undefined ? {} : { command: this.sshCommand }),
                        readyTimeoutMs: Math.max(2000, this.baseConfig.transport.connectTimeoutMs + 1000),
                    });
                }
                catch (error) {
                    if (this.stopping)
                        fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
                    this.logger.warn(`dsh-cooperation: managed tunnel for peer "${peerId}" is not ready yet; `
                        + sanitizeMessage(error instanceof Error ? error.message : 'SSH forwarding failed'));
                }
            }
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager was stopped during startup');
        }
        catch (error) {
            await this.cleanupResources();
            throw error;
        }
    }
    async cleanupResources() {
        await this.tunnels?.stop().catch(() => { });
        await new Promise((resolve) => {
            const server = this.control;
            this.control = undefined;
            if (server === undefined) {
                resolve();
                return;
            }
            server.close(() => resolve());
            for (const socket of this.controlSockets)
                socket.destroy();
            this.controlSockets.clear();
        });
        await this.runtime?.stop().catch(() => { });
        this.runtime = undefined;
        if (this.locatorPublished) {
            this.locatorPublished = false;
            await withdrawLocator(this.locatorDir, this.stateDir).catch(() => { });
        }
        if (this.lock !== undefined && this.state !== undefined) {
            // Retire the ephemeral control endpoint while still holding the instance
            // lock. Writing after release could overwrite a successor's new control
            // port, secret, or committed links with this retiring instance's snapshot.
            let directoryExists = false;
            try {
                directoryExists = (await stat(this.stateDir)).isDirectory();
            }
            catch {
                // A removed private directory already has no stale endpoint state to retire.
            }
            if (directoryExists) {
                const offline = structuredClone(this.state);
                offline.controlSecret = randomBytes(32).toString('base64url');
                delete offline.controlPort;
                await this.store.save(offline, false).catch(() => {
                    this.logger.warn('dsh-cooperation: could not retire the managed control endpoint state');
                });
            }
            this.state = undefined;
        }
        await this.lock?.release().catch(() => { });
        this.lock = undefined;
    }
    /** Stop tunnels, control endpoint, networking, and pending timers. */
    stop() {
        if (this.stopPromise !== undefined)
            return this.stopPromise;
        this.stopping = true;
        this.lifecycle.abort();
        this.stopPromise = (async () => {
            // Startup may be waiting on the lock, private state, or listener. Let it
            // observe `stopping` and unwind before releasing resources so it cannot
            // create a runtime or tunnel after stop has returned.
            await this.startPromise?.catch(() => { });
            await this.operation.catch(() => { });
            await this.cleanupResources();
            this.state = undefined;
        })();
        return this.stopPromise;
    }
    /** Delegate message sending to the currently configured runtime. */
    send(input) {
        return this.requireRuntime().send(input);
    }
    /** Delegate explicit unknown-message retry to the current runtime. */
    retry(input) {
        return this.requireRuntime().retry(input);
    }
    /** Delegate status scoped to the calling Session. */
    statusFor(senderSessionId) {
        return this.requireRuntime().statusFor(senderSessionId);
    }
    requireRuntime() {
        if (this.runtime === undefined || this.stopping) {
            fail('NOT_RUNNING', 'collaboration runtime is not available');
        }
        return this.runtime;
    }
    enqueue(work) {
        const run = this.operation.then(work);
        this.operation = run.then(() => { }, () => { });
        return run;
    }
    runtimeConfig(state) {
        const peers = {};
        for (const [peerId, peer] of Object.entries(state.peers)) {
            peers[peerId] = {
                tokenRef: 'REVIEW_COLLAB_MANAGED_CREDENTIAL',
                connect: { host: '127.0.0.1', port: peer.connectPort },
            };
        }
        const raw = {
            nodeId: state.nodeId,
            stateDir: this.stateDir,
            maxMessageBytes: this.baseConfig.maxMessageBytes,
            stateRetentionDays: this.baseConfig.stateRetentionDays,
            transport: {
                listen: { host: '127.0.0.1', port: state.listenerPort },
                peers,
                connectTimeoutMs: this.baseConfig.transport.connectTimeoutMs,
                handshakeTimeoutMs: this.baseConfig.transport.handshakeTimeoutMs,
                heartbeatIntervalMs: this.baseConfig.transport.heartbeatIntervalMs,
                idleTimeoutMs: this.baseConfig.transport.idleTimeoutMs,
                ackTimeoutMs: this.baseConfig.transport.ackTimeoutMs,
                maxFrameBytes: this.baseConfig.transport.maxFrameBytes,
                maxMessagesPerMinute: this.baseConfig.transport.maxMessagesPerMinute,
            },
            links: state.links.map(link => ({
                id: link.id,
                local: { ...link.local },
                remote: { ...link.remote },
                allowResume: link.allowResume,
            })),
        };
        return resolveRuntimeConfig(raw);
    }
    async installRuntime(state) {
        const repository = this.repository;
        if (repository === undefined)
            fail('NOT_RUNNING', 'managed collaboration repository is unavailable');
        const previous = this.runtime;
        this.runtime = undefined;
        if (previous !== undefined)
            await previous.stop();
        const config = this.runtimeConfig(state);
        const next = new CollaborationRuntime({
            config,
            repository,
            gateway: new DshSessionGateway(this.ctx),
            transportFactory: handlers => new TransportManager({
                nodeId: state.nodeId,
                transport: config.transport,
                resolveToken: peerNodeId => this.readToken(peerNodeId),
                handlers,
                logger: this.logger,
            }),
            logger: this.logger,
        });
        try {
            await next.start();
        }
        catch (error) {
            await next.stop().catch(() => { });
            throw error;
        }
        this.runtime = next;
    }
    async replaceRuntime(nextState, _previousState, resetPeerIds = []) {
        const runtime = this.runtime;
        if (runtime === undefined) {
            await this.installRuntime(nextState);
            return;
        }
        // Mutate only generic link/peer views in the live runtime. Unaffected peer
        // sockets and listeners stay alive; rotated or removed peers are detached
        // explicitly by TransportManager.updateConfig.
        runtime.updateConfig(this.runtimeConfig(nextState), resetPeerIds);
    }
    async saveToken(peerId, token) {
        await this.ctx.credentials.modifyRecord(tokenRecordKey(peerId), async () => ({
            kind: 'grant',
            payload: { version: 1, token },
        }));
    }
    async readToken(peerId) {
        try {
            const record = await this.ctx.credentials.readRecord(tokenRecordKey(peerId));
            if (record?.kind !== 'grant' || !isPlainObject(record.payload))
                return undefined;
            const token = record.payload.token;
            return typeof token === 'string' && Buffer.byteLength(token, 'utf8') >= MIN_TOKEN_BYTES ? token : undefined;
        }
        catch {
            return undefined;
        }
    }
    async restoreToken(peerId, previous) {
        try {
            if (previous === undefined)
                await this.ctx.credentials.deleteRecord(tokenRecordKey(peerId));
            else
                await this.saveToken(peerId, previous);
        }
        catch {
            this.logger.warn(`dsh-cooperation: could not restore managed credential for peer "${peerId}"`);
        }
    }
    reservedPorts(state) {
        const reserved = new Set([state.listenerPort]);
        if (state.controlPort !== undefined)
            reserved.add(state.controlPort);
        for (const peer of Object.values(state.peers)) {
            reserved.add(peer.connectPort);
            if (peer.tunnel !== undefined) {
                reserved.add(peer.tunnel.remoteListenerPort);
                reserved.add(peer.tunnel.remoteForwardPort);
            }
        }
        return reserved;
    }
    async allocateDistinctPort(state) {
        const reserved = this.reservedPorts(state);
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const port = await freeLoopbackPort();
            if (!reserved.has(port))
                return port;
        }
        fail('PORT_UNAVAILABLE', 'could not allocate an internal loopback port');
    }
    async resolveTargetSession(reference) {
        const normalized = reference.trim();
        if (normalized.length === 0 || normalized.length > 256) {
            fail('TARGET_NOT_FOUND', 'remote target Session was not found');
        }
        let sessions;
        try {
            sessions = await this.ctx.sessionQuery.listSessions(this.lifecycle.signal);
        }
        catch {
            fail('TARGET_UNAVAILABLE', 'remote Sessions could not be inspected');
        }
        const exact = sessions.find(session => session.header.id === normalized);
        let selected = exact?.header.id;
        if (selected === undefined) {
            const ordinary = sessions.filter(session => session.header.origin !== 'subagent');
            let titles;
            try {
                titles = await this.ctx.sessionQuery.readTitleSnapshots(ordinary.map(session => session.header.id), this.lifecycle.signal);
            }
            catch {
                fail('TARGET_UNAVAILABLE', 'remote Session titles could not be inspected');
            }
            const matches = titles.filter(result => result.status === 'fulfilled'
                && result.value.title?.title === normalized);
            if (matches.length > 1) {
                fail('TARGET_AMBIGUOUS', 'more than one remote Session has that title; use its exact Session id');
            }
            if (matches.length === 1 && matches[0]?.status === 'fulfilled')
                selected = matches[0].value.session.id;
        }
        if (selected === undefined)
            fail('TARGET_NOT_FOUND', 'no remote ordinary Session matches that id or title');
        const record = sessions.find(session => session.header.id === selected);
        if (record === undefined || record.header.origin === 'subagent') {
            fail('TARGET_SUBAGENT', 'the remote target is a subagent Session, not an ordinary Session');
        }
        if (this.ctx.workspaceRegistry.archivedSessionIds.includes(selected)) {
            fail('TARGET_ARCHIVED', 'the remote target Session is archived');
        }
        return selected;
    }
    async startControlServer(secret) {
        const server = createServer({ allowHalfOpen: false }, socket => this.acceptControl(socket, secret));
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen({ host: '127.0.0.1', port: 0 }, () => {
                server.off('error', reject);
                resolve();
            });
        });
        server.on('error', error => this.logger.warn(`dsh-cooperation: managed control endpoint error: ${sanitizeMessage(error.message)}`));
        const address = server.address();
        if (address === null || typeof address === 'string') {
            server.close();
            fail('CONTROL_UNAVAILABLE', 'managed control endpoint did not bind a TCP port');
        }
        this.control = server;
        return address.port;
    }
    acceptControl(socket, secret) {
        this.controlSockets.add(socket);
        socket.once('close', () => {
            this.controlSockets.delete(socket);
        });
        let buffer = Buffer.alloc(0);
        let handled = false;
        const finish = (response) => {
            if (handled)
                return;
            handled = true;
            clearTimeout(timer);
            const text = JSON.stringify(response);
            try {
                socket.end(`${text}\n`);
            }
            catch {
                socket.destroy();
            }
        };
        let timer = setTimeout(() => {
            socket.destroy();
        }, 15_000);
        timer.unref();
        socket.on('error', () => {
            if (!handled) {
                handled = true;
                clearTimeout(timer);
            }
        });
        socket.on('data', (chunk) => {
            if (handled)
                return;
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > MAX_CONTROL_BYTES) {
                finish({ ok: false, error: { code: 'INVALID_CONTROL_REQUEST', message: 'control request is too large' } });
                return;
            }
            const newline = buffer.indexOf(10);
            if (newline < 0)
                return;
            let raw;
            try {
                raw = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
            }
            catch {
                finish({ ok: false, error: { code: 'INVALID_CONTROL_REQUEST', message: 'control request is invalid' } });
                return;
            }
            if (!isPlainObject(raw) || !secretsEqual(secret, raw.secret)) {
                finish({ ok: false, error: { code: 'CONTROL_AUTHENTICATION_FAILED', message: 'control request was not accepted' } });
                return;
            }
            if (raw.action === 'invite') {
                if (this.pendingPairings > 0) {
                    finish({
                        ok: false,
                        error: {
                            code: 'PAIRING_BUSY',
                            message: 'another pairing request is in progress on the remote host; retry shortly',
                        },
                    });
                    return;
                }
                this.enqueue(async () => {
                    if (this.stopping)
                        fail('NOT_RUNNING', 'collaboration manager is stopping');
                    const invite = validateInvite(raw.invite);
                    return this.acceptInvite(invite);
                }).then(result => finish({ ok: true, result }), error => finish(this.controlError(error)));
                return;
            }
            if (raw.action === 'remove') {
                if (typeof raw.requesterNodeId !== 'string' || !isSafeIdentifier(raw.requesterNodeId)
                    || (raw.linkId !== undefined
                        && (typeof raw.linkId !== 'string' || !isSafeIdentifier(raw.linkId)))) {
                    finish({ ok: false, error: { code: 'INVALID_REMOVE_REQUEST', message: 'removal request is invalid' } });
                    return;
                }
                const request = {
                    action: 'remove',
                    requesterNodeId: raw.requesterNodeId,
                    ...(raw.linkId === undefined ? {} : { linkId: raw.linkId }),
                };
                this.enqueue(async () => {
                    if (this.stopping)
                        fail('NOT_RUNNING', 'collaboration manager is stopping');
                    return this.acceptRemove(request);
                }).then(result => finish({ ok: true, result }), error => finish(this.controlError(error)));
                return;
            }
            if (raw.action === 'inspect' || raw.action === 'rename' || raw.action === 'create') {
                if (!isPlainObject(raw.request)) {
                    finish({ ok: false, error: { code: 'INVALID_CONTROL_REQUEST', message: 'control request is invalid' } });
                    return;
                }
                if (this.sessionControlHandler === undefined || this.stopping) {
                    finish({
                        ok: false,
                        error: {
                            code: 'SESSION_CONTROL_UNAVAILABLE',
                            message: 'the collaboration plugin Session control domain is not running',
                        },
                    });
                    return;
                }
                // Native cold reads or Session setup may legitimately exceed the short
                // pairing-control read window. The helper replies within 60 seconds;
                // keep serving up to 90 so accepted work can commit even when its
                // response no longer reaches the caller, who then reports an unknown outcome.
                clearTimeout(timer);
                timer = setTimeout(() => {
                    socket.destroy();
                }, 90_000);
                timer.unref();
                const request = { action: raw.action, request: raw.request };
                this.sessionControlHandler(request).then(result => finish({ ok: true, result }), error => finish(this.controlError(error)));
                return;
            }
            finish({ ok: false, error: { code: 'UNSUPPORTED_CONTROL_ACTION', message: 'control action is not supported' } });
        });
    }
    controlError(error) {
        if (error instanceof CollaborationError) {
            return { ok: false, error: { code: error.code, message: sanitizeMessage(error.message) } };
        }
        this.logger.error(`dsh-cooperation: managed request failed: ${sanitizeMessage(error instanceof Error ? error.message : 'unknown error')}`);
        return { ok: false, error: { code: 'MANAGED_OPERATION_FAILED', message: 'managed collaboration request failed' } };
    }
    async acceptInvite(invite) {
        const state = this.state;
        const tunnels = this.tunnels;
        if (state === undefined || tunnels === undefined) {
            fail('NOT_RUNNING', 'managed collaboration state is unavailable');
        }
        if (invite.requesterNodeId === state.nodeId) {
            fail('SELF_COLLABORATION', 'a node cannot pair with itself');
        }
        const targetSessionId = await this.resolveTargetSession(invite.targetSession);
        const previousState = structuredClone(state);
        const next = structuredClone(state);
        const requester = { nodeId: invite.requesterNodeId, sessionId: invite.requesterSessionId };
        const local = { nodeId: state.nodeId, sessionId: targetSessionId };
        if (requester.nodeId === local.nodeId)
            fail('SELF_COLLABORATION', 'a node cannot pair with itself');
        const sameEndpoints = (candidate) => candidate.local.nodeId === local.nodeId && candidate.local.sessionId === local.sessionId
            && candidate.remote.nodeId === requester.nodeId && candidate.remote.sessionId === requester.sessionId;
        const existingLink = next.links.find(sameEndpoints);
        let link;
        if (existingLink !== undefined) {
            // Repeating a connection to the same pair of ordinary Sessions reuses the
            // generic link and refreshes credentials without creating duplicate state.
            existingLink.allowResume = invite.allowResume;
            link = existingLink;
        }
        else {
            if (next.links.some(candidate => candidate.id === invite.linkId)) {
                fail('LINK_ID_CONFLICT', 'this link id is already registered to different endpoints');
            }
            link = {
                id: invite.linkId,
                local: { ...local },
                remote: { ...requester },
                allowResume: invite.allowResume,
            };
            next.links.push(link);
        }
        const existingPeer = next.peers[invite.requesterNodeId];
        const existingTunnel = existingPeer?.tunnel;
        const connectPort = existingPeer?.connectPort ?? await this.allocateDistinctPort(next);
        next.peers[invite.requesterNodeId] = existingPeer ?? { connectPort };
        let responderOwnsTunnel = existingTunnel !== undefined;
        if (existingTunnel !== undefined) {
            // The peer record can outlive a supervised child, for example after an
            // earlier TUNNEL_FAILED stopped the child while keeping the registered
            // route. Only claim ownership after the forwarding is actually restored;
            // otherwise hand ownership to the requesting side and persist that change.
            try {
                await tunnels.ensure({
                    peerId: invite.requesterNodeId,
                    host: existingTunnel.host,
                    localListenerPort: state.listenerPort,
                    localForwardPort: existingPeer?.connectPort,
                    remoteListenerPort: existingTunnel.remoteListenerPort,
                    remoteForwardPort: existingTunnel.remoteForwardPort,
                    ...(this.sshCommand === undefined ? {} : { command: this.sshCommand }),
                    readyTimeoutMs: Math.max(2000, this.baseConfig.transport.connectTimeoutMs + 1000),
                });
            }
            catch (error) {
                responderOwnsTunnel = false;
                await tunnels.stopPeer(invite.requesterNodeId).catch(() => { });
                delete existingPeer?.tunnel;
                this.logger.warn(`dsh-cooperation: could not restore managed tunnel for peer "${invite.requesterNodeId}"; `
                    + `the requesting side will own forwarding: ${sanitizeMessage(error instanceof Error ? error.message : 'SSH forwarding failed')}`);
            }
        }
        const token = randomBytes(32).toString('base64url');
        const previousToken = await this.readToken(invite.requesterNodeId);
        try {
            await this.saveToken(invite.requesterNodeId, token);
            await this.store.save(next);
        }
        catch (error) {
            await this.restoreToken(invite.requesterNodeId, previousToken);
            throw error;
        }
        try {
            await this.replaceRuntime(next, previousState, [invite.requesterNodeId]);
            this.state = next;
        }
        catch (error) {
            await this.restoreToken(invite.requesterNodeId, previousToken);
            this.state = previousState;
            await this.store.save(previousState).catch(() => {
                this.logger.error('dsh-cooperation: could not restore persisted managed state after remote registration failure');
            });
            this.logger.error('dsh-cooperation: managed remote registration could not activate its runtime');
            fail('REMOTE_UPDATE_FAILED', sanitizeMessage(error instanceof Error ? error.message : 'remote runtime update failed'));
        }
        this.logger.info(`dsh-cooperation: registered link "${link.id}" for local Session "${targetSessionId}"`);
        return {
            remoteNodeId: state.nodeId,
            remoteSessionId: targetSessionId,
            listenerPort: state.listenerPort,
            connectPort,
            linkId: link.id,
            token,
            responderOwnsTunnel,
            ...(responderOwnsTunnel && existingTunnel !== undefined
                ? { requesterConnectPort: existingTunnel.remoteForwardPort }
                : {}),
        };
    }
    /**
     * Register a generic link from this ordinary Session to a remote ordinary Session.
     * All transport identities, credentials, and forwarding are provisioned internally.
     * Concurrent outbound registrations are serialized so each local commit
     * observes the response order of the remote credential rotations it caused,
     * without holding the per-instance state queue during the SSH round trip.
     * @param input - local caller, SSH host, target Session reference, and resume policy.
     * @returns model-facing link summary.
     */
    async connect(input) {
        const run = this.outboundQueue.then(() => this.connectExclusive(input));
        this.outboundQueue = run.then(() => { }, () => { });
        return run;
    }
    async connectExclusive(input) {
        if (this.stopping || this.state === undefined || this.tunnels === undefined) {
            fail('NOT_RUNNING', 'collaboration manager is not available');
        }
        if (input.signal.aborted)
            fail('CONNECT_CANCELLED', 'collaboration connection was cancelled');
        if (typeof input.host !== 'string' || input.host.length === 0 || input.host.length > 255
            || /\s/.test(input.host) || input.host.startsWith('-')) {
            fail('INVALID_SSH_HOST', 'host must be an SSH alias or user@host without shell metacharacters');
        }
        if (typeof input.targetSession !== 'string' || input.targetSession.trim().length === 0
            || input.targetSession.length > 256) {
            fail('TARGET_NOT_FOUND', 'remote target Session was not found');
        }
        const state = this.state;
        const linkId = `lnk-${randomBytes(12).toString('hex')}`;
        const invite = {
            action: 'invite',
            linkId,
            requesterNodeId: state.nodeId,
            requesterSessionId: input.senderSessionId,
            targetSession: input.targetSession.trim(),
            allowResume: input.allowResume,
        };
        // Network exchange must not occupy the per-instance mutation queue:
        // both peers may legitimately relay an invite to each other at once.
        this.pendingPairings += 1;
        try {
            const signal = AbortSignal.any([input.signal, this.lifecycle.signal]);
            const relay = await relayInvite(input.host, invite, signal, {
                ...(this.sshCommand === undefined ? {} : { command: this.sshCommand }),
                ...(this.remoteStateDir === undefined ? {} : { remoteStateDir: this.remoteStateDir }),
                ...(this.remoteLocatorDir === undefined ? {} : { remoteLocatorDir: this.remoteLocatorDir }),
                timeoutMs: Math.max(90_000, this.baseConfig.transport.connectTimeoutMs + 15_000),
            });
            if (!relay.ok)
                fail(relay.error.code, `could not register with "${input.host}": ${relay.error.message}`);
            if (this.stopping)
                fail('NOT_RUNNING', 'collaboration manager stopped during pairing');
            return await this.enqueue(() => this.commitConnect(input, relay.result));
        }
        finally {
            this.pendingPairings -= 1;
        }
    }
    async commitConnect(input, result) {
        const state = this.state;
        const tunnels = this.tunnels;
        if (this.stopping || state === undefined || tunnels === undefined) {
            fail('NOT_RUNNING', 'collaboration manager is not available');
        }
        if (!isPlainObject(result) || typeof result.remoteNodeId !== 'string' || !isSafeIdentifier(result.remoteNodeId)
            || result.remoteNodeId === state.nodeId
            || typeof result.remoteSessionId !== 'string' || !isSafeIdentifier(result.remoteSessionId)
            || !validPort(result.listenerPort) || !validPort(result.connectPort)
            || typeof result.linkId !== 'string' || !isSafeIdentifier(result.linkId)
            || typeof result.token !== 'string' || Buffer.byteLength(result.token, 'utf8') < MIN_TOKEN_BYTES
            || typeof result.responderOwnsTunnel !== 'boolean'
            || (result.responderOwnsTunnel
                ? !validPort(result.requesterConnectPort)
                : result.requesterConnectPort !== undefined)) {
            fail('REMOTE_INVALID_RESPONSE', 'remote plugin returned an invalid registration response');
        }
        const previousState = structuredClone(state);
        const next = structuredClone(state);
        const existing = next.peers[result.remoteNodeId];
        const hadLocalRegistration = Object.hasOwn(previousState.peers, result.remoteNodeId)
            || previousState.links.some(link => link.remote.nodeId === result.remoteNodeId);
        // The accepting plugin has already reused its link and rotated the shared
        // credential before this response reaches us. The same remote node may be
        // reachable through another SSH alias; adopt that route and let the tunnel
        // manager replace the old forwarding child instead of rejecting after the
        // peer has already changed its token.
        // A peer can only reach the other node through the tunnel owned by one
        // side. If the accepting side already supervises that tunnel, adopt its
        // requester-side dial port and drop any stale local forwarding instead of
        // starting a second tunnel that competes for the same loopback ports.
        const localConnectPort = result.responderOwnsTunnel
            ? result.requesterConnectPort
            : existing?.connectPort ?? await this.allocateDistinctPort(next);
        const peer = result.responderOwnsTunnel
            ? { connectPort: localConnectPort }
            : {
                connectPort: localConnectPort,
                tunnel: {
                    host: input.host,
                    remoteListenerPort: result.listenerPort,
                    remoteForwardPort: result.connectPort,
                },
            };
        next.peers[result.remoteNodeId] = peer;
        const requester = { nodeId: state.nodeId, sessionId: input.senderSessionId };
        const remote = { nodeId: result.remoteNodeId, sessionId: result.remoteSessionId };
        const sameEndpoints = (candidate) => candidate.local.nodeId === requester.nodeId && candidate.local.sessionId === requester.sessionId
            && candidate.remote.nodeId === remote.nodeId && candidate.remote.sessionId === remote.sessionId;
        const byId = next.links.find(candidate => candidate.id === result.linkId);
        if (byId !== undefined && !sameEndpoints(byId)) {
            fail('REMOTE_IDENTITY_CONFLICT', 'remote link id refers to different Session endpoints');
        }
        const existingLink = byId ?? next.links.find(sameEndpoints);
        if (existingLink !== undefined) {
            if (existingLink.id === result.linkId) {
                existingLink.allowResume = input.allowResume;
            }
            else {
                next.links = next.links.filter(candidate => candidate !== existingLink);
                next.links.push({
                    id: result.linkId,
                    local: { ...requester },
                    remote: { ...remote },
                    allowResume: input.allowResume,
                });
            }
        }
        else {
            next.links.push({
                id: result.linkId,
                local: { ...requester },
                remote: { ...remote },
                allowResume: input.allowResume,
            });
        }
        const previousToken = await this.readToken(result.remoteNodeId);
        try {
            await this.saveToken(result.remoteNodeId, result.token);
            await this.store.save(next);
        }
        catch (error) {
            // The accepting peer has already committed the rotated token. Restoring
            // an older token would break an existing link that is still valid on both
            // sides, so only a brand-new local registration is cleaned up.
            if (!hadLocalRegistration)
                await this.restoreToken(result.remoteNodeId, previousToken);
            throw error;
        }
        try {
            await this.replaceRuntime(next, previousState, [result.remoteNodeId]);
        }
        catch (error) {
            // Keep the authoritative rotated token for an existing registration;
            // rolling back metadata is enough for the next connect to converge.
            if (!hadLocalRegistration)
                await this.restoreToken(result.remoteNodeId, previousToken);
            this.state = previousState;
            await this.store.save(previousState).catch(() => {
                this.logger.error('dsh-cooperation: could not restore persisted managed state after runtime update failure');
            });
            fail('RUNTIME_UPDATE_FAILED', sanitizeMessage(error instanceof Error ? error.message : 'runtime update failed'));
        }
        this.state = next;
        if (existingLink !== undefined && existingLink.id !== result.linkId) {
            // The old id was replaced by the manager without an explicit removal.
            // Keep the chain in this activation so a later explicit removal of the
            // new id can still be attributed to an operation that recorded an ancestor.
            this.rememberLinkReplacement(existingLink.id, result.linkId);
        }
        if (result.responderOwnsTunnel) {
            await tunnels.stopPeer(result.remoteNodeId).catch(() => { });
        }
        else {
            try {
                await tunnels.ensure({
                    peerId: result.remoteNodeId,
                    host: input.host,
                    localListenerPort: next.listenerPort,
                    localForwardPort: peer.connectPort,
                    remoteListenerPort: result.listenerPort,
                    remoteForwardPort: result.connectPort,
                    ...(this.sshCommand === undefined ? {} : { command: this.sshCommand }),
                    readyTimeoutMs: Math.max(2000, this.baseConfig.transport.connectTimeoutMs + 1000),
                });
            }
            catch (error) {
                await tunnels.stopPeer(result.remoteNodeId).catch(() => { });
                this.logger.error(`dsh-cooperation: managed tunnel to "${input.host}" could not start`);
                // The peer has already committed the same link and rotated token.
                // Keep the local registration so both sides remain consistent; the user
                // can retry connect to restore forwarding or remove the link.
                fail('TUNNEL_FAILED', `${sanitizeMessage(error instanceof Error ? error.message : 'managed SSH forwarding could not start')}; `
                    + `link "${result.linkId}" was registered on both sides; retry connect or remove it`);
            }
        }
        this.logger.info(`dsh-cooperation: linked with node "${result.remoteNodeId}" as "${result.linkId}"`);
        return {
            link_id: result.linkId,
            local_node_id: state.nodeId,
            local_session_id: input.senderSessionId,
            remote_node_id: result.remoteNodeId,
            remote_session_id: result.remoteSessionId,
            allow_resume: input.allowResume,
            ready: true,
        };
    }
    /**
     * Remove one generic local Session link, revoke its per-peer credential when
     * no link to that peer remains, and notify the peer when this side owns the
     * SSH route. Local revocation succeeds even when the peer is offline.
     * @param input - calling Session, optional link id, and cancellation.
     */
    async remove(input) {
        if (input.signal.aborted)
            fail('REMOVE_CANCELLED', 'collaboration removal was cancelled');
        const removed = await this.enqueue(() => this.removeLocal(input.senderSessionId, input.linkId));
        let notified = false;
        let peerCredentialRevoked = false;
        let peerRemovalError;
        if (removed.host !== undefined) {
            const signal = AbortSignal.any([input.signal, this.lifecycle.signal]);
            try {
                const relay = await relayRemove(removed.host, {
                    action: 'remove',
                    requesterNodeId: removed.localNodeId,
                    linkId: removed.linkId,
                }, signal, {
                    ...(this.sshCommand === undefined ? {} : { command: this.sshCommand }),
                    ...(this.remoteStateDir === undefined ? {} : { remoteStateDir: this.remoteStateDir }),
                    ...(this.remoteLocatorDir === undefined ? {} : { remoteLocatorDir: this.remoteLocatorDir }),
                    timeoutMs: Math.max(90_000, this.baseConfig.transport.connectTimeoutMs + 15_000),
                });
                if (relay.ok) {
                    const result = relay.result;
                    if (!isPlainObject(result)
                        || typeof result.removed !== 'boolean'
                        || typeof result.removedLinks !== 'number' || !Number.isSafeInteger(result.removedLinks) || result.removedLinks < 0
                        || typeof result.credentialRevoked !== 'boolean'
                        || result.removed !== (result.removedLinks > 0)
                        || (!result.removed && result.credentialRevoked)) {
                        peerRemovalError = 'REMOTE_INVALID_RESPONSE: remote plugin returned an invalid removal result';
                    }
                    else {
                        notified = true;
                        peerCredentialRevoked = result.credentialRevoked;
                    }
                }
                else {
                    peerRemovalError = `${relay.error.code}: ${sanitizeMessage(relay.error.message)}`;
                }
            }
            catch (error) {
                peerRemovalError = sanitizeMessage(error instanceof Error ? error.message : 'remote removal failed');
            }
        }
        this.logger.info(`dsh-cooperation: removed local link "${removed.linkId}"`);
        return {
            link_id: removed.linkId,
            local_removed: true,
            local_credential_revoked: removed.credentialRevoked,
            peer_notified: notified,
            ...(peerRemovalError === undefined ? {} : { peer_removal_error: peerRemovalError }),
            peer_credential_revoked: peerCredentialRevoked,
        };
    }
    async removeLocal(senderSessionId, linkId) {
        const state = this.state;
        if (this.stopping || state === undefined || this.runtime === undefined) {
            fail('NOT_RUNNING', 'collaboration manager is not available');
        }
        const visible = state.links.filter(link => link.local.sessionId === senderSessionId);
        let target;
        if (linkId !== undefined) {
            target = visible.find(link => link.id === linkId);
            if (target === undefined) {
                fail('LINK_NOT_FOUND', 'no link with that id belongs to the calling Session');
            }
        }
        else if (visible.length === 1) {
            target = visible[0];
        }
        else if (visible.length === 0) {
            fail('LINK_NOT_FOUND', 'the calling Session has no registered remote Session link');
        }
        else {
            fail('LINK_AMBIGUOUS', 'the calling Session has multiple links; inspect status and remove each explicitly');
        }
        if (target === undefined)
            fail('LINK_NOT_FOUND', 'no matching remote Session link');
        const chosen = target;
        const peerId = chosen.remote.nodeId;
        const host = state.peers[chosen.remote.nodeId]?.tunnel?.host;
        const previousState = structuredClone(state);
        const next = structuredClone(state);
        next.links = next.links.filter(link => link.id !== chosen.id);
        const peerStillUsed = next.links.some(link => link.remote.nodeId === peerId);
        if (!peerStillUsed)
            delete next.peers[peerId];
        try {
            await this.store.save(next);
            await this.replaceRuntime(next, previousState, [peerId]);
        }
        catch (error) {
            await this.store.save(previousState).catch(() => { });
            throw error;
        }
        this.state = next;
        this.rememberRetiredLink(chosen.id);
        await this.notifyLinkRemoval(chosen.id, chosen.local.sessionId, this.supersededLinkIds(chosen.id));
        if (!peerStillUsed) {
            await this.tunnels?.stopPeer(peerId).catch(() => { });
        }
        let credentialRevoked = false;
        if (!peerStillUsed) {
            try {
                await this.ctx.credentials.deleteRecord(tokenRecordKey(peerId));
                credentialRevoked = true;
            }
            catch {
                this.logger.warn(`dsh-cooperation: could not revoke the local credential record for peer "${peerId}"`);
            }
        }
        return {
            linkId: chosen.id,
            localNodeId: state.nodeId,
            ...(host === undefined ? {} : { host }),
            credentialRevoked,
        };
    }
    async acceptRemove(request) {
        const state = this.state;
        if (this.stopping || state === undefined || this.runtime === undefined) {
            fail('NOT_RUNNING', 'collaboration manager is not available');
        }
        const targets = state.links.filter(link => link.remote.nodeId === request.requesterNodeId
            && (request.linkId === undefined || link.id === request.linkId));
        if (targets.length === 0) {
            return { removed: false, removedLinks: 0, credentialRevoked: false };
        }
        const previousState = structuredClone(state);
        const next = structuredClone(state);
        const ids = new Set(targets.map(link => link.id));
        next.links = next.links.filter(link => !ids.has(link.id));
        const peerStillUsed = next.links.some(link => link.remote.nodeId === request.requesterNodeId);
        if (!peerStillUsed)
            delete next.peers[request.requesterNodeId];
        await this.store.save(next);
        try {
            await this.replaceRuntime(next, previousState, [request.requesterNodeId]);
        }
        catch (error) {
            await this.store.save(previousState).catch(() => { });
            throw error;
        }
        this.state = next;
        for (const id of ids)
            this.rememberRetiredLink(id);
        for (const link of targets) {
            await this.notifyLinkRemoval(link.id, link.local.sessionId, this.supersededLinkIds(link.id));
        }
        if (!peerStillUsed)
            await this.tunnels?.stopPeer(request.requesterNodeId).catch(() => { });
        let credentialRevoked = false;
        if (!peerStillUsed) {
            try {
                await this.ctx.credentials.deleteRecord(tokenRecordKey(request.requesterNodeId));
                credentialRevoked = true;
            }
            catch {
                this.logger.warn('dsh-cooperation: could not revoke a remotely removed peer credential');
            }
        }
        return { removed: true, removedLinks: targets.length, credentialRevoked };
    }
}
//# sourceMappingURL=service.js.map