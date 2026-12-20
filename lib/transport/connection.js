import { createNonce, createProof, isUsableToken, verifyProof } from '../auth/proof.js';
import { PROTOCOL_VERSION } from '../protocol/types.js';
import { isPlainObject, isSafeIdentifier } from '../shared/validation.js';
import { FrameCodecError, FrameDecoder, encodeFrame } from './frame-codec.js';
import { ackFrame, messageFrame, pingFrame, pongFrame, } from './frames.js';
/** Failure thrown by `ready` when a connection cannot authenticate. */
export class ConnectionError extends Error {
    failure;
    name = 'ConnectionError';
    /**
     * @param failure - stable failure details.
     */
    constructor(failure) {
        super(failure.message);
        this.failure = failure;
    }
}
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}
const HELLO_KEYS = ['v', 'frame', 'nodeId', 'nonce', 'proof'];
const CHALLENGE_KEYS = ['v', 'frame', 'nodeId', 'nonce', 'proof'];
const READY_KEYS = ['v', 'frame', 'proof'];
function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every(key => allowed.includes(key));
}
function validNonce(value) {
    return typeof value === 'string' && value.length >= 16 && value.length <= 256;
}
/**
 * One authenticated, framed TCP connection.
 *
 * The class owns only the socket, handshake, heartbeat, and framing. Message
 * authorization and delivery belong to the collaboration runtime above it.
 */
export class PeerConnection {
    socket;
    role;
    localNodeId;
    expectedPeerNodeId;
    timing;
    resolveToken;
    onAppFrame;
    decoder;
    readyDeferred = deferred();
    closedDeferred = deferred();
    state;
    closedFlag = false;
    peerNodeIdValue;
    token;
    clientNonce;
    serverNonce;
    failure;
    closeReason = 'closed';
    handshakeTimer;
    heartbeatTimer;
    lastReceivedAt = Date.now();
    writeChain = Promise.resolve();
    deferredPayloads = [];
    deferredFlushScheduled = false;
    readySettled = false;
    closedDeferredSettled = false;
    /** Resolves with the authenticated peer node id, or rejects with ConnectionError. */
    ready;
    /** Resolves after the socket has closed. */
    closed;
    /**
     * @param options - socket and authentication settings.
     */
    constructor(options) {
        this.socket = options.socket;
        this.role = options.role;
        this.localNodeId = options.localNodeId;
        this.expectedPeerNodeId = options.expectedPeerNodeId;
        this.timing = options.timing;
        this.resolveToken = options.resolveToken;
        this.onAppFrame = options.onAppFrame;
        this.decoder = new FrameDecoder(options.timing.maxFrameBytes);
        this.state = options.role === 'initiator' ? 'initiating' : 'awaiting-hello';
        this.peerNodeIdValue = options.role === 'initiator' ? options.expectedPeerNodeId : undefined;
        this.ready = this.readyDeferred.promise;
        this.closed = this.closedDeferred.promise;
        // Consumers may observe only `closed`; avoid an unhandled rejection while keeping `ready` awaitable.
        void this.ready.catch(() => { });
        this.socket.setNoDelay(true);
        this.socket.on('data', this.onData);
        this.socket.on('error', this.onSocketError);
        this.socket.on('end', this.onSocketEnd);
        this.socket.on('close', this.onSocketClose);
        this.handshakeTimer = setTimeout(() => {
            this.terminate('handshake-failed', 'HANDSHAKE_TIMEOUT', 'authentication did not complete in time');
        }, this.timing.handshakeTimeoutMs);
        this.handshakeTimer.unref();
        if (this.role === 'initiator')
            void this.initiate();
    }
    /** Remote node identity known from configuration or the hello frame. */
    get peerNodeId() {
        return this.peerNodeIdValue;
    }
    /** Whether the connection completed mutual authentication. */
    get authenticated() {
        return this.state === 'authenticated' && !this.closedFlag;
    }
    /** Whether this socket was dialed locally rather than accepted by the listener. */
    get isInitiator() {
        return this.role === 'initiator';
    }
    /**
     * Node id that initiated this TCP connection. For an acceptor this is known
     * only after the peer hello has been received and authenticated.
     */
    get initiatorNodeId() {
        return this.role === 'initiator' ? this.localNodeId : this.peerNodeIdValue;
    }
    /**
     * Send one validated collaboration envelope.
     * @param envelope - authorized envelope produced by the plugin runtime.
     * @returns after the frame is handed to the kernel write queue.
     */
    sendMessage(envelope) {
        return this.sendAuthenticatedFrame(messageFrame(envelope));
    }
    /**
     * Send one protocol acknowledgement.
     * @param ack - acknowledgement produced by the receiving runtime.
     * @returns after the frame is handed to the kernel write queue.
     */
    sendAck(ack) {
        return this.sendAuthenticatedFrame(ackFrame(ack));
    }
    /**
     * Close the connection and release its timers.
     * @param reason - local close reason.
     */
    close(reason = 'local-close') {
        this.terminate(reason);
    }
    async initiate() {
        const expected = this.expectedPeerNodeId;
        if (expected === undefined) {
            this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'initiator has no expected peer');
            return;
        }
        try {
            const token = await this.resolveToken(expected);
            if (this.closedFlag)
                return;
            if (!isUsableToken(token)) {
                this.terminate('handshake-failed', 'TOKEN_UNAVAILABLE', 'peer token is unavailable or too short');
                return;
            }
            this.token = token;
            this.clientNonce = createNonce();
            const proof = createProof(token, 'hello', {
                clientNodeId: this.localNodeId,
                serverNodeId: expected,
                clientNonce: this.clientNonce,
            });
            this.state = 'awaiting-challenge';
            void this.sendFrame({
                v: PROTOCOL_VERSION,
                frame: 'hello',
                nodeId: this.localNodeId,
                nonce: this.clientNonce,
                proof,
            }).catch(() => {
                this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'could not send hello');
            });
        }
        catch {
            this.terminate('handshake-failed', 'TOKEN_UNAVAILABLE', 'peer token is unavailable');
        }
    }
    async acceptHello(frame) {
        if (this.role !== 'acceptor' || this.state !== 'awaiting-hello') {
            this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unexpected hello frame');
            return;
        }
        this.state = 'authenticating';
        if (!hasOnlyKeys(frame, HELLO_KEYS) || !isSafeIdentifier(frame.nodeId) || !validNonce(frame.nonce)) {
            this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'invalid hello frame');
            return;
        }
        this.peerNodeIdValue = frame.nodeId;
        try {
            const token = await this.resolveToken(frame.nodeId);
            if (this.closedFlag)
                return;
            if (!isUsableToken(token)) {
                this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed');
                return;
            }
            const fields = {
                clientNodeId: frame.nodeId,
                serverNodeId: this.localNodeId,
                clientNonce: frame.nonce,
            };
            if (!verifyProof(token, 'hello', fields, frame.proof)) {
                this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed');
                return;
            }
            this.token = token;
            this.clientNonce = frame.nonce;
            this.serverNonce = createNonce();
            const proof = createProof(token, 'challenge', { ...fields, serverNonce: this.serverNonce });
            this.state = 'awaiting-ready';
            void this.sendFrame({
                v: PROTOCOL_VERSION,
                frame: 'challenge',
                nodeId: this.localNodeId,
                nonce: this.serverNonce,
                proof,
            }).catch(() => {
                this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'could not send challenge');
            });
        }
        catch {
            this.terminate('handshake-failed', 'TOKEN_UNAVAILABLE', 'peer token is unavailable');
        }
    }
    handleChallenge(frame) {
        if (this.role !== 'initiator'
            || this.state !== 'awaiting-challenge'
            || this.token === undefined
            || this.clientNonce === undefined
            || this.expectedPeerNodeId === undefined) {
            this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unexpected challenge frame');
            return;
        }
        if (!hasOnlyKeys(frame, CHALLENGE_KEYS)
            || frame.nodeId !== this.expectedPeerNodeId
            || !validNonce(frame.nonce)) {
            this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed');
            return;
        }
        const fields = {
            clientNodeId: this.localNodeId,
            serverNodeId: this.expectedPeerNodeId,
            clientNonce: this.clientNonce,
            serverNonce: frame.nonce,
        };
        if (!verifyProof(this.token, 'challenge', fields, frame.proof)) {
            this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed');
            return;
        }
        this.serverNonce = frame.nonce;
        const proof = createProof(this.token, 'ready', fields);
        this.token = undefined;
        const ready = this.sendFrame({ v: PROTOCOL_VERSION, frame: 'ready', proof });
        this.finishAuthentication();
        void ready.catch(() => {
            this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'could not send ready');
        });
    }
    handleReady(frame) {
        if (this.role !== 'acceptor'
            || this.state !== 'awaiting-ready'
            || this.token === undefined
            || this.clientNonce === undefined
            || this.serverNonce === undefined
            || this.peerNodeIdValue === undefined) {
            this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unexpected ready frame');
            return;
        }
        if (!hasOnlyKeys(frame, READY_KEYS)) {
            this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed');
            return;
        }
        const fields = {
            clientNodeId: this.peerNodeIdValue,
            serverNodeId: this.localNodeId,
            clientNonce: this.clientNonce,
            serverNonce: this.serverNonce,
        };
        if (!verifyProof(this.token, 'ready', fields, frame.proof)) {
            this.terminate('handshake-failed', 'AUTHENTICATION_FAILED', 'peer authentication failed');
            return;
        }
        this.token = undefined;
        this.finishAuthentication();
    }
    finishAuthentication() {
        if (this.closedFlag || this.readySettled)
            return;
        if (this.peerNodeIdValue === undefined) {
            this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'peer identity is unavailable');
            return;
        }
        this.state = 'authenticated';
        this.clearHandshakeTimer();
        this.readySettled = true;
        this.lastReceivedAt = Date.now();
        this.heartbeatTimer = setInterval(() => this.heartbeat(), this.timing.heartbeatIntervalMs);
        this.heartbeatTimer.unref();
        this.readyDeferred.resolve(this.peerNodeIdValue);
    }
    heartbeat() {
        if (this.closedFlag)
            return;
        if (Date.now() - this.lastReceivedAt > this.timing.idleTimeoutMs) {
            this.terminate('idle-timeout', 'IDLE_TIMEOUT', 'connection heartbeat timed out');
            return;
        }
        void this.sendFrame(pingFrame()).catch(() => {
            this.terminate('io-error', 'CONNECTION_ERROR', 'connection write failed');
        });
    }
    onData = (chunk) => {
        if (this.closedFlag)
            return;
        this.lastReceivedAt = Date.now();
        const wasAuthenticated = this.state === 'authenticated';
        let payloads;
        try {
            payloads = this.decoder.push(chunk);
        }
        catch (error) {
            this.terminate('protocol-error', error instanceof FrameCodecError ? error.code : 'FRAME_INVALID', 'invalid framed message');
            return;
        }
        for (let index = 0; index < payloads.length; index += 1) {
            const payload = payloads[index];
            if (payload === undefined)
                continue;
            if (this.closedFlag)
                return;
            try {
                this.handlePayload(payload);
            }
            catch {
                this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame could not be processed');
                return;
            }
            if (!wasAuthenticated && this.state === 'authenticated' && index + 1 < payloads.length) {
                // Let the owning transport install (or reject) this newly authenticated
                // connection before any pipelined application frame is dispatched.
                this.deferredPayloads.push(...payloads.slice(index + 1));
                this.scheduleDeferredFlush();
                return;
            }
        }
    };
    scheduleDeferredFlush() {
        if (this.deferredFlushScheduled)
            return;
        this.deferredFlushScheduled = true;
        queueMicrotask(() => {
            this.deferredFlushScheduled = false;
            while (this.deferredPayloads.length > 0) {
                const payload = this.deferredPayloads.shift();
                if (payload === undefined)
                    continue;
                if (this.closedFlag) {
                    this.deferredPayloads.length = 0;
                    return;
                }
                try {
                    this.handlePayload(payload);
                }
                catch {
                    this.deferredPayloads.length = 0;
                    this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame could not be processed');
                    return;
                }
            }
        });
    }
    handlePayload(payload) {
        let frame;
        try {
            frame = JSON.parse(payload.toString('utf8'));
        }
        catch {
            this.terminate('protocol-error', 'INVALID_JSON', 'invalid JSON frame');
            return;
        }
        if (!isPlainObject(frame)) {
            this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame must be an object');
            return;
        }
        if (frame.v !== PROTOCOL_VERSION) {
            this.terminate('handshake-failed', 'UNSUPPORTED_PROTOCOL', 'unsupported collaboration protocol version');
            return;
        }
        switch (this.state) {
            case 'awaiting-hello':
                if (frame.frame !== 'hello') {
                    this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'expected hello frame');
                    return;
                }
                void this.acceptHello(frame).catch(() => {
                    this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'handshake failed');
                });
                return;
            case 'awaiting-challenge':
                if (frame.frame !== 'challenge') {
                    this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'expected challenge frame');
                    return;
                }
                this.handleChallenge(frame);
                return;
            case 'awaiting-ready':
                if (frame.frame !== 'ready') {
                    this.terminate('handshake-failed', 'HANDSHAKE_FAILED', 'expected ready frame');
                    return;
                }
                this.handleReady(frame);
                return;
            case 'authenticating':
            case 'initiating':
                this.terminate('protocol-error', 'PROTOCOL_ERROR', 'frame arrived before handshake completion');
                return;
            case 'authenticated':
                this.handleAuthenticatedFrame(frame);
                return;
        }
    }
    handleAuthenticatedFrame(frame) {
        switch (frame.frame) {
            case 'message':
                if (!hasOnlyKeys(frame, ['v', 'frame', 'envelope'])) {
                    this.terminate('protocol-error', 'PROTOCOL_ERROR', 'message frame has unexpected fields');
                    return;
                }
                this.onAppFrame(this, { v: PROTOCOL_VERSION, frame: 'message', envelope: frame.envelope });
                return;
            case 'ack':
                if (!hasOnlyKeys(frame, ['v', 'frame', 'ack'])) {
                    this.terminate('protocol-error', 'PROTOCOL_ERROR', 'ack frame has unexpected fields');
                    return;
                }
                this.onAppFrame(this, { v: PROTOCOL_VERSION, frame: 'ack', ack: frame.ack });
                return;
            case 'ping':
                if (!hasOnlyKeys(frame, ['v', 'frame'])) {
                    this.terminate('protocol-error', 'PROTOCOL_ERROR', 'ping frame has unexpected fields');
                    return;
                }
                void this.sendFrame(pongFrame()).catch(() => {
                    this.terminate('io-error', 'CONNECTION_ERROR', 'connection write failed');
                });
                return;
            case 'pong':
                if (!hasOnlyKeys(frame, ['v', 'frame'])) {
                    this.terminate('protocol-error', 'PROTOCOL_ERROR', 'pong frame has unexpected fields');
                }
                return;
            default:
                this.terminate('protocol-error', 'PROTOCOL_ERROR', 'unknown frame type');
        }
    }
    sendAuthenticatedFrame(frame) {
        if (!this.authenticated) {
            return Promise.reject(new Error('connection is not authenticated'));
        }
        return this.sendFrame(frame);
    }
    sendFrame(frame) {
        if (this.closedFlag)
            return Promise.reject(new Error('connection is closed'));
        const operation = this.writeChain.then(async () => {
            if (this.closedFlag)
                throw new Error('connection is closed');
            const buffer = encodeFrame(frame, this.timing.maxFrameBytes);
            await new Promise((resolve, reject) => {
                if (this.socket.destroyed || !this.socket.writable) {
                    reject(new Error('connection is not writable'));
                    return;
                }
                this.socket.write(buffer, (error) => {
                    if (error !== null && error !== undefined)
                        reject(error);
                    else
                        resolve();
                });
            });
        });
        this.writeChain = operation.catch(() => { });
        return operation;
    }
    onSocketError = () => {
        this.terminate('io-error', 'CONNECTION_ERROR', 'connection failed');
    };
    onSocketEnd = () => {
        this.terminate('peer-closed');
    };
    onSocketClose = () => {
        this.closedFlag = true;
        this.clearTimers();
        this.rejectReadyIfPending();
        if (!this.closedDeferredSettled) {
            this.closedDeferredSettled = true;
            this.closedDeferred.resolve({
                reason: this.closeReason,
                ...(this.failure === undefined ? {} : { failure: this.failure }),
            });
        }
    };
    terminate(reason, code, message) {
        if (this.closedFlag)
            return;
        this.closedFlag = true;
        this.closeReason = reason;
        if (code !== undefined || message !== undefined) {
            this.failure = {
                code: code ?? 'CONNECTION_FAILED',
                message: message ?? 'connection failed',
                ...(this.peerNodeIdValue === undefined ? {} : { peerNodeId: this.peerNodeIdValue }),
            };
        }
        this.clearTimers();
        this.rejectReadyIfPending();
        if (!this.socket.destroyed)
            this.socket.destroy();
        else if (!this.closedDeferredSettled) {
            // A close event will normally follow; resolve defensively if it already happened.
            queueMicrotask(() => {
                if (!this.closedDeferredSettled) {
                    this.closedDeferredSettled = true;
                    this.closedDeferred.resolve({
                        reason: this.closeReason,
                        ...(this.failure === undefined ? {} : { failure: this.failure }),
                    });
                }
            });
        }
    }
    clearTimers() {
        this.clearHandshakeTimer();
        if (this.heartbeatTimer !== undefined) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
    }
    clearHandshakeTimer() {
        if (this.handshakeTimer !== undefined) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = undefined;
        }
    }
    rejectReadyIfPending() {
        if (this.readySettled)
            return;
        this.readySettled = true;
        this.readyDeferred.reject(new ConnectionError(this.failure ?? {
            code: 'HANDSHAKE_FAILED',
            message: 'connection closed before authentication completed',
            ...(this.peerNodeIdValue === undefined ? {} : { peerNodeId: this.peerNodeIdValue }),
        }));
    }
}
//# sourceMappingURL=connection.js.map