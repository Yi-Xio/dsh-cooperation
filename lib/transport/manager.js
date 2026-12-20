import { sanitizeMessage } from '../shared/validation.js';
import { ConnectionError, PeerConnection, } from './connection.js';
import { connectLoopbackSocket } from './dialer.js';
import { LoopbackListener } from './listener.js';
import { chooseConnection } from './selection.js';
function errorMessageOf(error) {
    if (error instanceof ConnectionError) {
        return sanitizeMessage(`${error.failure.code}: ${error.failure.message}`);
    }
    if (error instanceof Error)
        return sanitizeMessage(error.message);
    return 'connection failed';
}
/**
 * Own loopback listeners and on-demand outbound dialing, with one authenticated
 * connection per peer.
 *
 * Starting the manager only binds the configured listener. Outbound sockets are
 * opened on demand by {@link ensureConnection} or as a retry after the active
 * connection was lost. {@link PeerConnection} owns per-socket authentication and
 * framing; this class owns peer selection, diagnostics, and waiters.
 */
export class TransportManager {
    nodeId;
    config;
    resolveToken;
    handlers;
    logger;
    timing;
    listener;
    connections = new Set();
    active = new Map();
    inboundChains = new Map();
    peerStatus = new Map();
    waiters = new Map();
    dialAttempts = new Map();
    startPromise;
    stopPromise;
    stopped = false;
    abort = new AbortController();
    /** @param options - transport configuration, token resolver, callbacks, and logger. */
    constructor(options) {
        this.nodeId = options.nodeId;
        this.config = options.transport;
        this.resolveToken = options.resolveToken;
        this.handlers = options.handlers;
        this.logger = options.logger;
        this.timing = {
            handshakeTimeoutMs: options.transport.handshakeTimeoutMs,
            heartbeatIntervalMs: options.transport.heartbeatIntervalMs,
            idleTimeoutMs: options.transport.idleTimeoutMs,
            maxFrameBytes: options.transport.maxFrameBytes,
        };
        this.listener = new LoopbackListener(socket => this.acceptSocket(socket), error => this.logger.warn(`dsh-cooperation: listener error: ${sanitizeMessage(error.message)}`));
        for (const peerId of Object.keys(options.transport.peers)) {
            this.peerStatus.set(peerId, { state: 'waiting' });
        }
    }
    /**
     * Start the configured listener only. No outbound connection is attempted here.
     * A listener bind failure rejects activation.
     */
    async start() {
        if (this.startPromise !== undefined)
            return this.startPromise;
        this.startPromise = this.doStart();
        try {
            await this.startPromise;
        }
        catch (error) {
            this.stopped = true;
            this.abort.abort();
            this.rejectAllWaiters(new Error('collaboration transport is stopped'));
            await this.listener.close();
            throw error;
        }
    }
    /** Stop listening, close every socket, and wait for in-flight dials and inbound work. */
    async stop() {
        if (this.stopPromise !== undefined)
            return this.stopPromise;
        this.stopPromise = (async () => {
            this.stopped = true;
            this.abort.abort();
            this.rejectAllWaiters(new Error('collaboration transport is stopped'));
            for (const connection of [...this.connections])
                connection.close('local-close');
            await this.listener.close();
            await Promise.allSettled([...this.dialAttempts.values()]);
            await Promise.allSettled([...this.inboundChains.values()]);
            this.active.clear();
            this.peerStatus.forEach((status) => {
                status.state = 'stopped';
            });
        })();
        return this.stopPromise;
    }
    /**
     * Apply a peer-only configuration change while keeping the listener and all
     * unaffected peer sockets alive. Listener, timing, and frame limits are
     * immutable for this running transport; they require a coordinated restart.
     */
    updateConfig(next, resetPeerIds = []) {
        if (this.stopped)
            throw new Error('collaboration transport is stopped');
        if (JSON.stringify(next.listen ?? null) !== JSON.stringify(this.config.listen ?? null)) {
            throw new Error('transport listener cannot change while running');
        }
        const immutable = [
            'connectTimeoutMs', 'handshakeTimeoutMs', 'heartbeatIntervalMs',
            'idleTimeoutMs', 'ackTimeoutMs', 'maxFrameBytes', 'maxMessagesPerMinute',
        ];
        if (immutable.some(key => next[key] !== this.config[key])) {
            throw new Error('transport timing and frame limits cannot change while running');
        }
        const previous = this.config;
        this.config = next;
        const reset = new Set(resetPeerIds);
        try {
            for (const peerId of Object.keys(previous.peers)) {
                if (Object.hasOwn(next.peers, peerId))
                    continue;
                this.rejectWaiters(peerId, new Error(`peer "${peerId}" is no longer configured`));
                this.retirePeerConnection(peerId);
                this.peerStatus.delete(peerId);
            }
            for (const peerId of Object.keys(next.peers)) {
                const changed = JSON.stringify(previous.peers[peerId]) !== JSON.stringify(next.peers[peerId]);
                if (!Object.hasOwn(previous.peers, peerId)) {
                    this.peerStatus.set(peerId, { state: 'waiting' });
                }
                else if (reset.has(peerId) || changed) {
                    this.retirePeerConnection(peerId);
                    this.peerStatus.set(peerId, { state: 'waiting' });
                }
            }
        }
        catch (error) {
            this.config = previous;
            throw error;
        }
    }
    /**
     * Detach the active socket and close every still-authenticating socket for
     * one peer before a rotated credential can be reused. A handshake that
     * already read the old token must not become active after the rotation.
     * In-flight sends on the active socket become unknown; other peers are
     * untouched.
     */
    retirePeerConnection(peerId) {
        const connection = this.active.get(peerId);
        if (connection !== undefined) {
            this.active.delete(peerId);
            // The active socket is detached even when the peer itself is being removed.
            // Notify the runtime unconditionally so in-flight sends become unknown now
            // rather than waiting for their acknowledgement timer.
            this.handlers.handlePeerDisconnected(peerId);
        }
        for (const candidate of [...this.connections]) {
            if (candidate.peerNodeId === peerId)
                candidate.close('local-close');
        }
    }
    /**
     * Wait for an authenticated peer connection, dialing its configured loopback
     * target when none is active. Concurrent callers share one dial attempt; once
     * connected, the same socket is used for both directions.
     */
    ensureConnection(peerNodeId, signal) {
        return new Promise((resolve, reject) => {
            if (this.stopped) {
                reject(new Error('collaboration transport is stopped'));
                return;
            }
            const peer = this.config.peers[peerNodeId];
            if (peer === undefined) {
                reject(new Error(`peer "${peerNodeId}" is not configured`));
                return;
            }
            if (this.hasConnection(peerNodeId)) {
                resolve();
                return;
            }
            if (signal?.aborted) {
                reject(new Error('connection wait was cancelled'));
                return;
            }
            if (peer.connect === undefined) {
                reject(new Error(`peer "${peerNodeId}" has no loopback connect target; `
                    + 'configure one to initiate a connection, or wait for the peer to connect'));
                return;
            }
            const waiter = this.addWaiter(peerNodeId, signal, resolve, reject);
            if (this.hasConnection(peerNodeId)) {
                this.removeWaiter(peerNodeId, waiter);
                resolve();
                return;
            }
            this.startDialAttempt(peerNodeId, peer.connect);
        });
    }
    /** Send one envelope on the authenticated connection for a peer. */
    sendEnvelope(peerNodeId, envelope) {
        const connection = this.active.get(peerNodeId);
        if (connection === undefined || !connection.authenticated) {
            return Promise.reject(new Error(`no authenticated connection to peer "${peerNodeId}"`));
        }
        return connection.sendMessage(envelope);
    }
    /** Whether an authenticated connection to a peer is currently active. */
    hasConnection(peerNodeId) {
        return this.active.get(peerNodeId)?.authenticated === true;
    }
    /** Snapshot transport state without credentials or message bodies. */
    status() {
        const listening = this.listener.address;
        const peers = Object.keys(this.config.peers).sort().map((peerId) => {
            const status = this.peerStatus.get(peerId) ?? { state: 'stopped' };
            return {
                peerId,
                state: status.state,
                connected: this.hasConnection(peerId),
                ...(status.lastError === undefined ? {} : { lastError: status.lastError }),
                ...(status.since === undefined ? {} : { since: status.since }),
            };
        });
        return {
            ...(listening === undefined ? {} : { listening }),
            peers,
        };
    }
    async doStart() {
        const configure = this.config.listen;
        if (configure === undefined)
            return;
        const address = await this.listener.start(configure.host, configure.port);
        this.logger.info(`dsh-cooperation: listening on ${address.host}:${address.port}`);
    }
    acceptSocket(socket) {
        if (this.stopped) {
            socket.destroy();
            return;
        }
        this.trackConnection(new PeerConnection({
            socket,
            role: 'acceptor',
            localNodeId: this.nodeId,
            timing: this.timing,
            resolveToken: this.resolveToken,
            onAppFrame: this.onAppFrame,
        }));
    }
    trackConnection(connection) {
        this.connections.add(connection);
        void connection.ready.then(peerNodeId => this.registerConnection(peerNodeId, connection), error => this.connectionFailed(connection, error));
        void connection.closed.then(close => this.connectionClosed(connection, close));
    }
    /**
     * Install one authenticated connection. An active incumbent is replaced only
     * when the deterministic rule selects the candidate; otherwise the duplicate
     * candidate is closed without disturbing the incumbent.
     */
    registerConnection(peerNodeId, connection) {
        if (this.stopped || !connection.authenticated) {
            connection.close('local-close');
            return;
        }
        if (!Object.hasOwn(this.config.peers, peerNodeId)) {
            this.logger.warn(`dsh-cooperation: rejecting connection from unconfigured peer "${peerNodeId}"`);
            connection.close('local-close');
            return;
        }
        const initiator = connection.initiatorNodeId;
        if (initiator === undefined) {
            connection.close('local-close');
            return;
        }
        const previous = this.active.get(peerNodeId);
        if (previous !== undefined && previous !== connection) {
            const incumbent = previous.authenticated ? previous.initiatorNodeId : undefined;
            if (chooseConnection(incumbent, initiator) === 'incumbent') {
                this.logger.info(`dsh-cooperation: closing duplicate connection to peer "${peerNodeId}"`);
                connection.close('local-close');
                return;
            }
            // Pending sends on the replaced socket can no longer receive their acknowledgement there.
            this.handlers.handlePeerDisconnected(peerNodeId);
            previous.close('local-close');
        }
        this.active.set(peerNodeId, connection);
        this.peerStatus.set(peerNodeId, { state: 'connected', since: new Date().toISOString() });
        this.logger.info(`dsh-cooperation: peer "${peerNodeId}" connected`);
        this.resolveWaiters(peerNodeId);
    }
    connectionFailed(connection, error) {
        if (this.stopped)
            return;
        // Locally initiated handshakes are reported by the owning dial attempt.
        if (connection.isInitiator)
            return;
        const message = errorMessageOf(error);
        const peerNodeId = connection.peerNodeId;
        if (peerNodeId !== undefined && this.config.peers[peerNodeId] !== undefined) {
            this.setPeerError(peerNodeId, message);
        }
        else {
            this.logger.warn(`dsh-cooperation: incoming connection failed: ${message}`);
        }
    }
    connectionClosed(connection, close) {
        this.connections.delete(connection);
        const peerNodeId = connection.peerNodeId;
        if (peerNodeId === undefined)
            return;
        if (this.active.get(peerNodeId) !== connection)
            return;
        this.active.delete(peerNodeId);
        if (this.stopped)
            return;
        this.handlers.handlePeerDisconnected(peerNodeId);
        if (!Object.hasOwn(this.config.peers, peerNodeId)) {
            this.peerStatus.delete(peerNodeId);
            return;
        }
        this.peerStatus.set(peerNodeId, {
            state: this.dialAttempts.has(peerNodeId) ? 'connecting' : 'waiting',
            ...(close.failure === undefined ? {} : {
                lastError: sanitizeMessage(`${close.failure.code}: ${close.failure.message}`),
            }),
            since: new Date().toISOString(),
        });
    }
    setPeerError(peerNodeId, message) {
        const current = this.peerStatus.get(peerNodeId);
        if (current === undefined || current.state === 'stopped')
            return;
        const changed = current.lastError !== message;
        if (this.hasConnection(peerNodeId)) {
            if (changed) {
                this.logger.warn(`dsh-cooperation: peer "${peerNodeId}": ${message}`);
            }
            return;
        }
        this.peerStatus.set(peerNodeId, {
            ...current,
            lastError: message,
            since: new Date().toISOString(),
        });
        if (changed) {
            this.logger.warn(`dsh-cooperation: peer "${peerNodeId}": ${message}`);
        }
    }
    addWaiter(peerNodeId, signal, resolve, reject) {
        let waiters = this.waiters.get(peerNodeId);
        if (waiters === undefined) {
            waiters = new Set();
            this.waiters.set(peerNodeId, waiters);
        }
        let waiter;
        const onAbort = () => {
            this.removeWaiter(peerNodeId, waiter);
            reject(new Error('connection wait was cancelled'));
        };
        waiter = {
            resolve,
            reject,
            cleanup: () => {
                if (signal !== undefined)
                    signal.removeEventListener('abort', onAbort);
            },
        };
        waiters.add(waiter);
        if (signal !== undefined)
            signal.addEventListener('abort', onAbort, { once: true });
        return waiter;
    }
    removeWaiter(peerNodeId, waiter) {
        waiter.cleanup();
        const waiters = this.waiters.get(peerNodeId);
        if (waiters === undefined)
            return;
        waiters.delete(waiter);
        if (waiters.size === 0)
            this.waiters.delete(peerNodeId);
    }
    resolveWaiters(peerNodeId) {
        const waiters = this.waiters.get(peerNodeId);
        if (waiters === undefined)
            return;
        this.waiters.delete(peerNodeId);
        for (const waiter of waiters) {
            waiter.cleanup();
            waiter.resolve();
        }
    }
    rejectWaiters(peerNodeId, error) {
        const waiters = this.waiters.get(peerNodeId);
        if (waiters === undefined)
            return;
        this.waiters.delete(peerNodeId);
        for (const waiter of waiters) {
            waiter.cleanup();
            waiter.reject(error);
        }
    }
    rejectAllWaiters(error) {
        for (const peerNodeId of [...this.waiters.keys()]) {
            this.rejectWaiters(peerNodeId, error);
        }
    }
    /**
     * Start one shared outbound dial attempt for a peer. The attempt lives until
     * authentication succeeds or fails; individual ensure callers may stop waiting
     * without cancelling the socket work for other callers.
     */
    startDialAttempt(peerId, target) {
        if (this.dialAttempts.has(peerId))
            return;
        this.peerStatus.set(peerId, { state: 'connecting', since: new Date().toISOString() });
        const attempt = this.runDialAttempt(peerId, target);
        this.dialAttempts.set(peerId, attempt);
        void attempt.finally(() => {
            if (this.dialAttempts.get(peerId) === attempt)
                this.dialAttempts.delete(peerId);
        }).catch(() => { });
    }
    async runDialAttempt(peerId, target) {
        try {
            const socket = await connectLoopbackSocket(target, {
                timeoutMs: this.config.connectTimeoutMs,
                signal: this.abort.signal,
            });
            if (this.stopped) {
                socket.destroy();
                throw new Error('collaboration transport is stopped');
            }
            const connection = new PeerConnection({
                socket,
                role: 'initiator',
                localNodeId: this.nodeId,
                expectedPeerNodeId: peerId,
                timing: this.timing,
                resolveToken: this.resolveToken,
                onAppFrame: this.onAppFrame,
            });
            this.trackConnection(connection);
            await connection.ready;
            if (this.stopped)
                throw new Error('collaboration transport is stopped');
            // Registration is attached before this continuation. Either this socket or
            // a winning inbound socket must now be the active connection.
            if (!this.hasConnection(peerId))
                throw new Error('connection was not accepted');
            // Clear before returning so a caller reacting to connection loss can start
            // a fresh attempt without joining a finished one.
            this.dialAttempts.delete(peerId);
        }
        catch (error) {
            if (this.stopped) {
                this.dialAttempts.delete(peerId);
                this.rejectWaiters(peerId, new Error('collaboration transport is stopped'));
                return;
            }
            if (!Object.hasOwn(this.config.peers, peerId)) {
                this.dialAttempts.delete(peerId);
                this.peerStatus.delete(peerId);
                return;
            }
            if (this.hasConnection(peerId)) {
                this.dialAttempts.delete(peerId);
                return;
            }
            const message = errorMessageOf(error);
            // The attempt is about to finish. Remove it before rejecting waiters so a
            // rejection handler that immediately asks again starts a new attempt.
            this.dialAttempts.delete(peerId);
            this.peerStatus.set(peerId, { state: 'waiting', lastError: message, since: new Date().toISOString() });
            this.logger.warn(`dsh-cooperation: peer "${peerId}": ${message}`);
            this.rejectWaiters(peerId, new Error(message));
        }
    }
    onAppFrame = (connection, frame) => {
        if (this.stopped)
            return;
        const peerNodeId = connection.peerNodeId;
        if (peerNodeId === undefined)
            return;
        // A losing duplicate can finish authentication just before selection
        // closes it. Only the connection currently installed for this peer may
        // dispatch application frames or acknowledgements.
        if (this.active.get(peerNodeId) !== connection)
            return;
        if (frame.frame === 'ack') {
            try {
                this.handlers.handleAck(peerNodeId, frame.ack);
            }
            catch (error) {
                this.logger.warn(`dsh-cooperation: ack handler failed: ${sanitizeMessage(errorMessageOf(error))}`);
            }
            return;
        }
        const previous = this.inboundChains.get(connection) ?? Promise.resolve();
        const next = previous.then(async () => {
            if (this.stopped)
                return;
            let ack;
            try {
                ack = await this.handlers.handleEnvelope(peerNodeId, frame.envelope);
            }
            catch (error) {
                this.logger.error(`dsh-cooperation: envelope handler failed: ${sanitizeMessage(errorMessageOf(error))}`);
                return;
            }
            try {
                await connection.sendAck(ack);
            }
            catch (error) {
                this.logger.warn(`dsh-cooperation: could not send acknowledgement: ${sanitizeMessage(errorMessageOf(error))}`);
            }
        }).catch((error) => {
            this.logger.error(`dsh-cooperation: inbound message processing failed: ${sanitizeMessage(errorMessageOf(error))}`);
        });
        this.inboundChains.set(connection, next);
        void next.finally(() => {
            if (this.inboundChains.get(connection) === next)
                this.inboundChains.delete(connection);
        });
    };
}
//# sourceMappingURL=manager.js.map