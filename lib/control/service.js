import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { relaySessionControl } from '../managed/remote.js';
import { CollaborationError } from '../runtime/errors.js';
import { isPlainObject, isSafeIdentifier, sanitizeMessage, utf8ByteLength } from '../shared/validation.js';
import { DshSessionControlAdapter } from './dsh-adapter.js';
import { parseRemoteInspection, parseTargetCreateResult } from './schema.js';
import { ControlRepository, MAX_REVOKED_LINKS, creationKey } from './store.js';
const DISALLOWED_CONTENT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const OPERATION_ID = /^op-[a-f0-9]{24}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const SSH_TARGET = /^[A-Za-z0-9](?:[A-Za-z0-9._@:%+-]*[A-Za-z0-9])?$/;
function nowIso(now) {
    return now().toISOString();
}
function isFailure(error) {
    return error instanceof CollaborationError;
}
function failure(code, message, cause) {
    throw new CollaborationError(message, code, cause === undefined ? undefined : { cause });
}
function publicStage(stage) {
    if (stage.status !== 'pending')
        return { ...stage };
    return {
        ...stage,
        status: 'unknown',
        code: stage.code ?? 'OUTCOME_UNKNOWN',
        message: stage.message ?? 'the outcome was not confirmed; inspect this operation before repeating side effects',
    };
}
function finalStage(status) {
    return status === 'succeeded' || status === 'accepted' || status === 'rejected'
        || status === 'not_requested' || status === 'not_applicable';
}
function stageError(code, message, status = 'unknown') {
    const normalized = /^[A-Z][A-Z0-9_]{1,63}$/.test(code)
        ? code
        : status === 'rejected' ? 'CREATE_REJECTED' : 'OUTCOME_UNKNOWN';
    return { status, code: normalized, message: sanitizeMessage(message, 300) };
}
function stageFromError(error, fallbackCode) {
    if (isFailure(error))
        return stageError(error.code, error.message);
    return stageError(fallbackCode, error instanceof Error ? error.message : 'operation failed');
}
function validateHost(host) {
    if (host === undefined)
        return;
    if (typeof host !== 'string' || host.length === 0 || host.length > 255 || !SSH_TARGET.test(host)) {
        failure('INVALID_SSH_HOST', 'host must be a plain SSH alias or user@host accepted by the SSH relay');
    }
}
function validateSessionId(sessionId) {
    if (!isSafeIdentifier(sessionId))
        failure('INVALID_TARGET_SESSION', 'session_id must be an exact Session identifier');
}
function requestFingerprint(input) {
    return createHash('sha256')
        .update(JSON.stringify({ v: 1, host: input.host ?? null, prompt: input.prompt ?? null, title: input.title ?? null }), 'utf8')
        .digest('hex');
}
function validatePrompt(prompt, maxBytes) {
    if (typeof prompt !== 'string' || prompt.trim().length === 0)
        failure('INVALID_PROMPT', 'prompt must contain non-whitespace text');
    if (DISALLOWED_CONTENT_CONTROLS.test(prompt))
        failure('INVALID_PROMPT', 'prompt contains disallowed control characters');
    if (utf8ByteLength(prompt) > maxBytes)
        failure('INVALID_PROMPT', `prompt exceeds ${maxBytes} bytes`);
}
/**
 * Product-level Session control domain. It owns the idempotent create state
 * machine, passive observation, rename, and target-side handling of restricted
 * SSH control actions. Existing messaging remains the delivery transport.
 */
export class SessionControlService {
    managed;
    adapter;
    options;
    now;
    relayControl;
    lifecycle = new AbortController();
    repository;
    stopping = false;
    startPromise;
    operations = new Map();
    targetLocks = new Map();
    observedLinks = new Map();
    active = new Set();
    revokedLinks = new Map();
    /** @param options - Host context, private directory, manager seam, and optional test controls. */
    constructor(options) {
        this.options = options;
        this.managed = options.managed;
        this.now = options.now ?? (() => new Date());
        this.relayControl = options.relayControl ?? relaySessionControl;
        this.adapter = options.adapter ?? new DshSessionControlAdapter(options.ctx, this.now);
        // Install before manager startup so an explicit removal that races opening
        // the control ledger is retained in memory and flushed below.
        this.managed.setLinkRemovalObserver?.((linkId, localSessionId, supersededLinkIds) => this.recordLinkRevocation(linkId, localSessionId, supersededLinkIds));
    }
    /** Open private control state. */
    async start() {
        if (this.stopping)
            failure('NOT_RUNNING', 'Session control domain stopped before it started');
        if (this.startPromise !== undefined)
            return this.startPromise;
        this.startPromise = (async () => {
            this.repository = await ControlRepository.open(this.options.stateDir, {
                ...(this.options.retentionDays === undefined ? {} : { retentionDays: this.options.retentionDays }),
                now: this.now,
            });
            const storedRevocations = this.repository.snapshot().revokedLinks;
            const observedRevocations = [...this.revokedLinks];
            this.revokedLinks.clear();
            for (const [linkId, record] of Object.entries(storedRevocations)) {
                this.revokedLinks.set(linkId, record.localSessionId);
            }
            for (const [linkId, localSessionId] of observedRevocations)
                this.rememberRevokedLink(linkId, localSessionId);
            for (const [linkId, localSessionId] of [...this.revokedLinks]) {
                if (storedRevocations[linkId] === undefined)
                    await this.recordLinkRevocation(linkId, localSessionId);
            }
            await this.reconcileEstablishedLinks();
        })();
        return this.startPromise;
    }
    /** Stop accepting new work and wait for already admitted operations to settle. */
    async stop() {
        this.stopping = true;
        this.lifecycle.abort(new Error('Session control domain stopped'));
        // Startup may be opening or reconciling the private ledger under the
        // manager's lock. Let it settle before the manager is allowed to release
        // that lock to a successor instance.
        await this.startPromise?.catch(() => { });
        await Promise.allSettled([
            ...this.operations.values(),
            ...this.targetLocks.values(),
            ...this.active,
        ]);
    }
    track(work) {
        this.active.add(work);
        const forget = () => { this.active.delete(work); };
        void work.then(forget, forget);
        return work;
    }
    repo() {
        if (this.repository === undefined)
            failure('NOT_RUNNING', 'Session control domain is not available');
        return this.repository;
    }
    rememberRevokedLink(linkId, localSessionId) {
        this.revokedLinks.delete(linkId);
        this.revokedLinks.set(linkId, localSessionId);
        while (this.revokedLinks.size > MAX_REVOKED_LINKS) {
            const oldest = this.revokedLinks.keys().next().value;
            if (oldest === undefined)
                break;
            this.revokedLinks.delete(oldest);
        }
    }
    async recordLinkRevocation(linkId, localSessionId, supersededLinkIds = []) {
        this.rememberRevokedLink(linkId, localSessionId);
        const repository = this.repository;
        if (repository === undefined)
            return;
        const related = new Set([linkId, ...supersededLinkIds]);
        await repository.update((draft) => {
            delete draft.revokedLinks[linkId];
            draft.revokedLinks[linkId] = { localSessionId, retiredAt: nowIso(this.now) };
            const keys = Object.keys(draft.revokedLinks);
            for (let index = 0; index < keys.length - MAX_REVOKED_LINKS; index += 1) {
                delete draft.revokedLinks[keys[index]];
            }
            // The manager may have committed a replacement whose control write then
            // failed. Attribute an explicit removal to a still-open operation through
            // its recorded id, this activation's observation, or the manager's
            // automatic-replacement lineage. A terminal operation keeps its history;
            // a confirmed link follows the replacement so a later manual link cannot
            // be mistaken for it after the replacement is explicitly revoked.
            for (const record of Object.values(draft.operations)) {
                if (record.host === null || record.link.status === 'rejected' || this.operationTerminal(record)
                    || record.linkId === linkId)
                    continue;
                const observedLinkId = this.observedLinks.get(record.operationId);
                const associated = (record.linkId !== undefined && related.has(record.linkId))
                    || (record.link.status === 'succeeded' && record.link.link_id !== undefined
                        && related.has(record.link.link_id))
                    || (observedLinkId !== undefined && related.has(observedLinkId));
                if (!associated)
                    continue;
                if (record.link.status === 'succeeded') {
                    record.link = { status: 'succeeded', link_id: linkId };
                }
                record.linkId = linkId;
                record.updatedAt = nowIso(this.now);
            }
        });
        for (const [operationId, observedLinkId] of this.observedLinks) {
            if (related.has(observedLinkId))
                this.observedLinks.delete(operationId);
        }
    }
    nodeId() {
        return this.managed.nodeId;
    }
    relayOptions() {
        return {
            ...(this.options.sshCommand === undefined ? {} : { command: this.options.sshCommand }),
            ...(this.options.remoteStateDir === undefined ? {} : { remoteStateDir: this.options.remoteStateDir }),
            ...(this.options.remoteLocatorDir === undefined ? {} : { remoteLocatorDir: this.options.remoteLocatorDir }),
            timeoutMs: this.options.relayTimeoutMs ?? 90_000,
        };
    }
    /**
     * Recover automatic links that were committed in the manager's durable
     * ledger before the source operation could persist their link id. This keeps
     * an explicit later removal distinguishable from a link that never existed.
     */
    async reconcileEstablishedLinks() {
        const recovered = new Map();
        for (const record of Object.values(this.repo().snapshot().operations)) {
            if (record.host === null || record.target === undefined
                || record.link.status === 'rejected')
                continue;
            const linkId = this.managed.localLinkId(record.requesterSessionId, record.target.sessionId, record.target.nodeId);
            if (record.link.status === 'succeeded') {
                // Keep a confirmed replacement observable in this activation without
                // rewriting the confirmed stage. If delivery was uncertain the stage
                // must stay on the original id; if the replacement is explicitly
                // removed, its revocation can still be attributed to this operation.
                if (!this.operationTerminal(record) && linkId !== undefined && record.linkId !== undefined
                    && linkId !== record.linkId
                    && !this.linkExplicitlyRemoved(record.linkId)) {
                    this.observedLinks.set(record.operationId, linkId);
                }
                continue;
            }
            // Fill a missing observation, or a manager-confirmed automatic
            // replacement. A different id is never adopted when the recorded one
            // has durable explicit-removal evidence.
            if (linkId !== undefined
                && (record.linkId === undefined
                    || (record.linkId !== linkId && !this.linkExplicitlyRemoved(record.linkId)))) {
                recovered.set(record.operationId, linkId);
            }
        }
        if (recovered.size === 0)
            return;
        await this.repo().update((draft) => {
            for (const [operationId, linkId] of recovered) {
                const record = draft.operations[operationId];
                if (record === undefined || record.link.status === 'succeeded' || record.link.status === 'rejected'
                    || (record.linkId !== undefined && record.linkId !== linkId
                        && this.linkExplicitlyRemoved(record.linkId)))
                    continue;
                record.linkId = linkId;
                record.updatedAt = nowIso(this.now);
            }
        });
    }
    /**
     * Inspect one explicitly named ordinary Session locally or over SSH.
     * @param input - target identity, optional SSH host, and cancellation.
     * @returns passive point-in-time snapshot.
     */
    inspect(input) {
        return this.track(this.runInspect(input));
    }
    async runInspect(input) {
        if (this.stopping)
            failure('NOT_RUNNING', 'Session control domain is stopping');
        validateSessionId(input.sessionId);
        validateHost(input.host);
        const signal = AbortSignal.any([input.signal, this.lifecycle.signal]);
        if (input.host === undefined) {
            const result = await this.adapter.inspect(input.sessionId, signal);
            return { ...result, via: 'local', node_id: this.nodeId() };
        }
        const relay = await this.relayControl(input.host, {
            action: 'inspect',
            request: { sessionId: input.sessionId },
        }, signal, this.relayOptions());
        if (!relay.ok)
            this.throwRelayFailure(input.host, relay.error, false, 'inspection');
        const result = parseRemoteInspection(relay.result, input.sessionId);
        if (result === undefined) {
            failure('REMOTE_INVALID_RESPONSE', 'the remote plugin returned an invalid Session inspection');
        }
        return { ...result, via: 'remote', host: input.host };
    }
    /**
     * Rename one explicitly named ordinary Session locally or over SSH.
     * @param input - target identity, raw title, optional SSH host, and cancellation.
     * @returns actual normalized title and committed sequence.
     */
    rename(input) {
        return this.track(this.runRename(input));
    }
    async runRename(input) {
        if (this.stopping)
            failure('NOT_RUNNING', 'Session control domain is stopping');
        validateSessionId(input.sessionId);
        validateHost(input.host);
        if (typeof input.title !== 'string' || input.title.length > 32_768) {
            failure('INVALID_TITLE', 'title must be text within the supported input bound');
        }
        const signal = AbortSignal.any([input.signal, this.lifecycle.signal]);
        if (input.host === undefined) {
            const accepted = await this.adapter.rename(input.sessionId, input.title, signal);
            return {
                via: 'local',
                node_id: this.nodeId(),
                session_id: input.sessionId,
                title: accepted.title,
                seq: accepted.seq,
            };
        }
        const relay = await this.relayControl(input.host, {
            action: 'rename',
            request: { sessionId: input.sessionId, title: input.title },
        }, signal, this.relayOptions());
        if (!relay.ok)
            this.throwRelayFailure(input.host, relay.error, true, 'rename');
        const result = relay.result;
        if (!isPlainObject(result) || result.session_id !== input.sessionId
            || !isSafeIdentifier(result.node_id)
            || typeof result.title !== 'string' || result.title.trim().length === 0 || result.title.length > 32_768
            || typeof result.seq !== 'number' || !Number.isSafeInteger(result.seq) || result.seq < 0) {
            failure('RENAME_OUTCOME_UNKNOWN', 'the remote plugin returned an invalid or incomplete rename result');
        }
        return { via: 'remote', host: input.host, node_id: result.node_id, session_id: result.session_id, title: result.title, seq: result.seq };
    }
    relayFailure(error, outcomeSensitive) {
        const original = sanitizeMessage(error.message, 300);
        if (error.code === 'REMOTE_HELPER_INVALID' || error.code === 'UNSUPPORTED_CONTROL_ACTION'
            || error.code === 'SESSION_CONTROL_UNAVAILABLE') {
            return {
                code: 'REMOTE_UNSUPPORTED',
                message: 'the target plugin does not support Session control or its control domain is unavailable; update the plugin on that machine',
            };
        }
        if (error.code === 'REMOTE_PLUGIN_NOT_READY') {
            return { code: 'REMOTE_PLUGIN_NOT_READY', message: original || 'the collaboration plugin is not running on the target host' };
        }
        if (error.code === 'REMOTE_PLUGIN_TIMEOUT' || error.code === 'SSH_TIMEOUT') {
            return outcomeSensitive
                ? { code: 'RENAME_OUTCOME_UNKNOWN', message: 'the SSH request timed out before the rename outcome was confirmed; the title may have changed' }
                : { code: 'REMOTE_TIMEOUT', message: original || 'the target did not answer in time' };
        }
        if (error.code === 'CONNECT_CANCELLED' && outcomeSensitive) {
            return {
                code: 'RENAME_OUTCOME_UNKNOWN',
                message: 'the request was cancelled after it may have been sent; the title may have changed',
            };
        }
        if (error.code === 'SSH_RELAY_FAILED') {
            return outcomeSensitive
                ? { code: 'RENAME_OUTCOME_UNKNOWN', message: 'the SSH connection ended before the rename outcome was confirmed; the title may have changed' }
                : { code: 'SSH_RELAY_FAILED', message: original || 'the SSH relay failed before the target returned an answer' };
        }
        if (error.code === 'REMOTE_PLUGIN_UNAVAILABLE' || error.code === 'REMOTE_PLUGIN_INVALID_RESPONSE'
            || error.code === 'REMOTE_HELPER_FAILED') {
            return outcomeSensitive
                ? { code: 'RENAME_OUTCOME_UNKNOWN', message: 'the SSH connection ended before the rename outcome was confirmed; the title may have changed' }
                : { code: 'REMOTE_PLUGIN_UNAVAILABLE', message: original || 'the target plugin did not answer through the SSH control channel' };
        }
        return { code: error.code, message: original || 'the remote operation failed' };
    }
    throwRelayFailure(host, error, outcomeSensitive, operation) {
        const mapped = this.relayFailure(error, outcomeSensitive);
        failure(mapped.code, `${operation} on "${host}" failed: ${mapped.message}`);
    }
    operationTerminal(record) {
        if (record.create.status === 'rejected')
            return true;
        if (record.create.status !== 'succeeded')
            return false;
        if (!finalStage(record.title.status))
            return false;
        if (!finalStage(record.link.status))
            return false;
        if (record.prompt.status !== 'not_requested' && record.prompt.status !== 'accepted' && record.prompt.status !== 'rejected') {
            return false;
        }
        return true;
    }
    reportFor(record) {
        return {
            operation_id: record.operationId,
            via: record.host === null ? 'local' : 'remote',
            ...(record.host === null ? {} : { host: record.host }),
            requester: { node_id: record.requesterNodeId, session_id: record.requesterSessionId },
            ...(record.target === undefined ? {} : {
                target: {
                    node_id: record.target.nodeId,
                    session_id: record.target.sessionId,
                    cwd: record.target.cwd,
                    agent_preset: record.target.agentPreset,
                },
            }),
            stages: {
                create: publicStage(record.create),
                title: publicStage(record.title),
                link: publicStage(record.link),
                prompt: publicStage(record.prompt),
            },
        };
    }
    async updateOperation(operationId, mutate) {
        await this.repo().update((draft) => {
            const record = draft.operations[operationId];
            if (record === undefined)
                throw new Error('operation disappeared from control state');
            mutate(record);
            record.updatedAt = nowIso(this.now);
        });
    }
    /**
     * Create one ordinary Session with optional title and initial prompt,
     * reporting every stage and preserving the operation reference for retries.
     * @param input - request fields or an operation reference, caller, and cancellation.
     * @returns staged report; domain failures after admission are represented in stages.
     */
    create(input) {
        return this.track(this.runCreate(input));
    }
    async runCreate(input) {
        if (this.stopping)
            failure('NOT_RUNNING', 'Session control domain is stopping');
        if (!isSafeIdentifier(input.requesterSessionId))
            failure('NOT_AUTHORIZED_SENDER', 'calling Session identity is invalid');
        let record;
        if (input.operationId !== undefined) {
            if (!OPERATION_ID.test(input.operationId))
                failure('INVALID_OPERATION_ID', 'operation_id is not a valid create operation reference');
            record = this.repo().snapshot().operations[input.operationId];
            if (record === undefined)
                failure('OPERATION_NOT_FOUND', 'no create operation with that operation_id is retained on this node');
            if (record.requesterNodeId !== this.nodeId() || record.requesterSessionId !== input.requesterSessionId) {
                failure('OPERATION_CONFLICT', 'this operation belongs to a different calling Session or node');
            }
            if (!input.hasRequestFields) {
                const active = this.operations.get(record.operationId);
                if (active !== undefined)
                    return active;
                const zeroFieldLocalRecovery = record.host === null && !record.promptRequested && !record.titleRequested
                    && record.create.status !== 'succeeded' && record.create.status !== 'rejected';
                if (!zeroFieldLocalRecovery)
                    return this.reportFor(record);
            }
            if (this.operationTerminal(record)) {
                // Terminal operations still reject changed request fields before returning the original result.
            }
        }
        validateHost(input.host);
        if (input.prompt !== undefined) {
            validatePrompt(input.prompt, this.options.maxPromptBytes);
            if (input.title !== undefined && typeof input.title !== 'string')
                failure('INVALID_TITLE', 'title must be text');
        }
        if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 32_768)) {
            failure('INVALID_TITLE', 'title must be text within the supported input bound');
        }
        const fingerprint = requestFingerprint({
            ...(input.host === undefined ? {} : { host: input.host }),
            ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
            ...(input.title === undefined ? {} : { title: input.title }),
        });
        if (record !== undefined) {
            if (record.fingerprint !== fingerprint) {
                failure('OPERATION_CONFLICT', 'the supplied request fields differ from the original create operation');
            }
            if (this.operationTerminal(record))
                return this.reportFor(record);
        }
        else {
            const operationId = `op-${randomBytes(12).toString('hex')}`;
            const plannedSessionId = `session-${randomUUID()}`;
            const timestamp = nowIso(this.now);
            const titleRequested = input.title !== undefined;
            const promptRequested = input.prompt !== undefined;
            const remote = input.host !== undefined;
            const fresh = {
                operationId,
                requesterNodeId: this.nodeId(),
                requesterSessionId: input.requesterSessionId,
                host: input.host ?? null,
                fingerprint,
                plannedSessionId,
                promptRequested,
                titleRequested,
                createdAt: timestamp,
                updatedAt: timestamp,
                create: { status: 'pending' },
                title: titleRequested ? { status: 'pending' } : { status: 'not_requested' },
                link: remote ? { status: 'not_run' } : { status: 'not_applicable' },
                prompt: promptRequested ? { status: 'not_run' } : { status: 'not_requested' },
            };
            await this.repo().update((draft) => {
                draft.operations[operationId] = fresh;
            });
            record = fresh;
        }
        const operationId = record.operationId;
        const active = this.operations.get(operationId);
        if (active !== undefined)
            return active;
        const run = this.executeCreate(operationId, input);
        this.operations.set(operationId, run);
        try {
            return await run;
        }
        finally {
            if (this.operations.get(operationId) === run)
                this.operations.delete(operationId);
        }
    }
    async executeCreate(operationId, input) {
        if (this.stopping)
            failure('NOT_RUNNING', 'Session control domain is stopping');
        let record = this.repo().snapshot().operations[operationId];
        if (record === undefined)
            failure('OPERATION_NOT_FOUND', 'create operation is no longer retained');
        const signal = AbortSignal.any([input.signal, this.lifecycle.signal]);
        // Resolve or advance the target-side create/title stages.
        const titleNeedsResolution = record.titleRequested && !finalStage(record.title.status);
        const createNeedsResolution = record.create.status !== 'succeeded' && record.create.status !== 'rejected';
        if (createNeedsResolution || (record.create.status === 'succeeded' && titleNeedsResolution)) {
            await this.updateOperation(operationId, (draft) => {
                if (draft.create.status !== 'succeeded' && draft.create.status !== 'rejected')
                    draft.create = { status: 'pending' };
            });
            record = this.repo().snapshot().operations[operationId];
            // Once creation has been confirmed, a retry only resolves the title.
            // Its failures must never demote the durable create/target result.
            const resolvingTitleOnly = record.create.status === 'succeeded';
            const payload = {
                operationId,
                requesterNodeId: record.requesterNodeId,
                requesterSessionId: record.requesterSessionId,
                fingerprint: record.fingerprint,
                plannedSessionId: record.plannedSessionId,
                ...(input.title === undefined ? {} : { title: input.title }),
            };
            let targetResult;
            let failed;
            if (record.host === null) {
                try {
                    targetResult = await this.handleTargetCreate(payload, signal);
                }
                catch (error) {
                    if (isFailure(error) && error.code === 'OPERATION_CONFLICT')
                        throw error;
                    failed = stageFromError(error, 'CREATE_OUTCOME_UNKNOWN');
                }
            }
            else {
                try {
                    const relay = await this.relayControl(record.host, {
                        action: 'create',
                        request: payload,
                    }, signal, this.relayOptions());
                    if (relay.ok) {
                        const parsed = parseTargetCreateResult(relay.result, {
                            plannedSessionId: payload.plannedSessionId,
                            titleRequested: payload.title !== undefined,
                        });
                        const contradictsConfirmedCreate = resolvingTitleOnly && parsed !== undefined
                            && (parsed.create.status !== 'succeeded' || parsed.node_id !== record.target?.nodeId
                                || parsed.session_id !== record.target?.sessionId);
                        if (parsed === undefined || contradictsConfirmedCreate) {
                            failed = stageError('OUTCOME_UNKNOWN', resolvingTitleOnly
                                ? 'the remote plugin returned an invalid title retry result'
                                : 'the remote plugin returned an invalid create result');
                        }
                        else {
                            targetResult = parsed;
                        }
                    }
                    else {
                        if (resolvingTitleOnly) {
                            const mapped = this.relayFailure(relay.error, true);
                            failed = stageError(mapped.code, mapped.message);
                        }
                        else {
                            const mapped = this.relayFailure(relay.error, false);
                            const notExecuted = mapped.code === 'REMOTE_UNSUPPORTED' || mapped.code === 'REMOTE_PLUGIN_NOT_READY'
                                || mapped.code === 'INVALID_SSH_HOST' || mapped.code === 'SSH_UNAVAILABLE' || mapped.code === 'REMOTE_HELPER_UNAVAILABLE';
                            if (mapped.code === 'CONNECT_CANCELLED') {
                                // The relay also uses CONNECT_CANCELLED when an in-flight request
                                // is cancelled. It may already have created the target Session,
                                // so cancellation cannot be reported as "not run".
                                failed = {
                                    status: 'unknown',
                                    code: 'CREATE_OUTCOME_UNKNOWN',
                                    message: 'the create request was cancelled before its outcome was confirmed; the Session may exist',
                                };
                            }
                            else if (notExecuted) {
                                failed = stageError(mapped.code, mapped.message, 'not_run');
                            }
                            else {
                                failed = stageError(mapped.code, mapped.code === 'REMOTE_TIMEOUT'
                                    ? 'calling the target timed out before the create outcome was confirmed; the Session may exist'
                                    : mapped.message);
                            }
                        }
                    }
                }
                catch (error) {
                    if (resolvingTitleOnly) {
                        failed = stageFromError(error, 'OUTCOME_UNKNOWN');
                    }
                    else if (signal.aborted) {
                        failed = stageError('OUTCOME_UNKNOWN', 'create request was cancelled after it may have been sent');
                    }
                    else {
                        failed = stageFromError(error, 'OUTCOME_UNKNOWN');
                    }
                }
            }
            if (resolvingTitleOnly && targetResult !== undefined
                && (targetResult.create.status !== 'succeeded' || targetResult.node_id !== record.target?.nodeId
                    || targetResult.session_id !== record.target?.sessionId)) {
                targetResult = undefined;
                failed = stageError('OUTCOME_UNKNOWN', 'the target returned a result that contradicts the confirmed creation');
            }
            await this.updateOperation(operationId, (draft) => {
                if (targetResult !== undefined) {
                    if (resolvingTitleOnly) {
                        draft.title = publicStage(targetResult.title);
                    }
                    else {
                        const create = publicStage(targetResult.create);
                        draft.create = create;
                        draft.title = publicStage(targetResult.title);
                        if (create.status === 'succeeded' && typeof targetResult.session_id === 'string') {
                            draft.target = {
                                nodeId: targetResult.node_id,
                                sessionId: targetResult.session_id,
                                cwd: typeof targetResult.cwd === 'string' ? targetResult.cwd : null,
                                agentPreset: typeof targetResult.agent_preset === 'string' ? targetResult.agent_preset : null,
                            };
                        }
                    }
                }
                else if (failed !== undefined) {
                    if (resolvingTitleOnly) {
                        draft.title = failed;
                    }
                    else {
                        draft.create = failed;
                        if (failed.status !== 'succeeded') {
                            draft.title = draft.titleRequested ? { status: 'not_run' } : { status: 'not_requested' };
                        }
                    }
                }
                if (draft.create.status !== 'succeeded' && draft.host !== null && draft.link.status === 'pending') {
                    draft.link = { status: 'not_run' };
                }
            });
            record = this.repo().snapshot().operations[operationId];
        }
        if (record.create.status !== 'succeeded' || record.target === undefined)
            return this.reportFor(record);
        if (record.host === null) {
            return this.completeLocalPrompt(operationId, input, signal);
        }
        return this.completeRemoteLinkAndPrompt(operationId, input, signal);
    }
    async completeLocalPrompt(operationId, input, signal) {
        let record = this.repo().snapshot().operations[operationId];
        const target = record.target;
        if (target === undefined)
            return this.reportFor(record);
        if (!record.promptRequested)
            return this.reportFor(record);
        if (record.prompt.status === 'accepted' || record.prompt.status === 'rejected')
            return this.reportFor(record);
        if (record.prompt.status === 'pending' || record.prompt.status === 'unknown') {
            try {
                const recovered = await this.adapter.findInitialPromptReceipt({
                    operationId,
                    senderNodeId: record.requesterNodeId,
                    senderSessionId: record.requesterSessionId,
                    targetSessionId: target.sessionId,
                    signal,
                });
                if (recovered !== undefined) {
                    await this.updateOperation(operationId, (draft) => {
                        draft.prompt = { status: 'accepted', message_id: recovered };
                    });
                }
                else {
                    await this.updateOperation(operationId, (draft) => {
                        draft.prompt = {
                            status: 'unknown',
                            code: 'PROMPT_OUTCOME_UNKNOWN',
                            message: 'the local injection outcome is unknown; it will not be sent again automatically',
                        };
                    });
                }
            }
            catch (error) {
                await this.updateOperation(operationId, (draft) => {
                    draft.prompt = stageFromError(error, 'PROMPT_OUTCOME_UNKNOWN');
                    if (draft.prompt.status !== 'rejected')
                        draft.prompt.status = 'unknown';
                });
            }
            return this.reportFor(this.repo().snapshot().operations[operationId]);
        }
        // not_run is the only state from which a new local injection is admitted.
        if (input.prompt === undefined)
            return this.reportFor(record);
        await this.updateOperation(operationId, (draft) => {
            draft.prompt = { status: 'pending' };
        });
        let injected;
        try {
            injected = await this.adapter.injectInitialPrompt({
                operationId,
                senderNodeId: record.requesterNodeId,
                senderSessionId: record.requesterSessionId,
                targetSessionId: target.sessionId,
                prompt: input.prompt,
                signal,
            });
        }
        catch (error) {
            await this.updateOperation(operationId, (draft) => {
                if (isFailure(error) && error.code === 'PROMPT_OUTCOME_UNKNOWN') {
                    draft.prompt = stageError('PROMPT_OUTCOME_UNKNOWN', error.message);
                }
                else if (isFailure(error) && ['TARGET_ARCHIVED', 'TARGET_SUBAGENT', 'TARGET_NOT_FOUND'].includes(error.code)) {
                    draft.prompt = stageError(error.code, error.message, 'rejected');
                }
                else {
                    // Failures before inbox insertion are safe to retry explicitly; no message was admitted.
                    draft.prompt = stageFromError(error, 'PROMPT_OUTCOME_UNKNOWN');
                    if (draft.prompt.code === 'OUTCOME_UNKNOWN')
                        draft.prompt.code = 'PROMPT_OUTCOME_UNKNOWN';
                    if (draft.prompt.status !== 'rejected')
                        draft.prompt.status = 'not_run';
                }
            });
            record = this.repo().snapshot().operations[operationId];
            return this.reportFor(record);
        }
        try {
            await this.updateOperation(operationId, (draft) => {
                draft.prompt = { status: 'accepted', message_id: injected.messageId };
            });
        }
        catch {
            // The native inbox accepted the prompt, but its source receipt could
            // not be made durable. The persisted pending marker is reported as
            // unknown and is never auto-reinjected; the next explicit retry checks
            // the target log for the plugin marker.
        }
        record = this.repo().snapshot().operations[operationId];
        return this.reportFor(record);
    }
    linkRevocationObserved(record, linkIds) {
        if (this.linkExplicitlyRemoved(linkIds))
            return true;
        if (linkIds.length === 0)
            return false;
        const target = record.target;
        // A managed reconnect can replace the remembered id without any explicit
        // removal. Only treat a missing remembered id as revocation when the
        // manager no longer has a link to the same endpoints at all.
        const currentLinkId = target === undefined
            ? undefined
            : this.managed.localLinkId(record.requesterSessionId, target.sessionId, target.nodeId);
        return currentLinkId === undefined;
    }
    linkExplicitlyRemoved(linkIds) {
        const ids = typeof linkIds === 'string' ? [linkIds] : linkIds;
        return ids.some(linkId => this.revokedLinks.has(linkId)
            || this.managed.wasLocalLinkRemoved?.(linkId) === true);
    }
    async settleRevokedLink(operationId) {
        await this.updateOperation(operationId, (draft) => {
            draft.link = {
                status: 'rejected',
                code: 'LINK_REVOKED',
                message: 'the automatic link was explicitly removed before the link stage was confirmed; retry will not recreate it',
            };
            if (draft.promptRequested && draft.prompt.status !== 'accepted' && draft.prompt.status !== 'rejected') {
                draft.prompt = {
                    status: 'rejected',
                    code: 'LINK_REVOKED',
                    message: 'the automatic link was removed explicitly; the created Session exists but retry will not recreate the link or send the prompt',
                };
            }
        });
        this.observedLinks.delete(operationId);
        return this.reportFor(this.repo().snapshot().operations[operationId]);
    }
    async removeRetiredLink(record, linkId) {
        try {
            // Cleanup belongs to the revoked attempt, not to the individual caller's
            // cancelled signal, but stopping the control domain must still release
            // any remote-removal relay so the manager can stop and free its lock.
            await this.managed.remove({
                senderSessionId: record.requesterSessionId,
                linkId,
                signal: this.lifecycle.signal,
            });
        }
        catch {
            // The link may already be absent, or local cleanup may have failed. The
            // operation is settled as revoked either way and never reuses this id.
        }
    }
    async settleConfirmedReplacementRevoked(operationId, linkId) {
        await this.updateOperation(operationId, (draft) => {
            draft.link = { status: 'succeeded', link_id: linkId };
            draft.linkId = linkId;
            if (draft.prompt.status === 'pending' || draft.prompt.status === 'unknown') {
                const messageId = draft.prompt.message_id ?? draft.promptMessageId;
                draft.prompt = {
                    status: 'unknown',
                    code: 'LINK_REVOKED',
                    message: 'the automatic link was removed explicitly after prompt delivery was attempted; delivery remains unconfirmed and retry will not recreate the link or resend the prompt',
                    ...(messageId === undefined ? {} : { message_id: messageId }),
                };
            }
            else {
                draft.prompt = {
                    status: 'rejected',
                    code: 'LINK_REVOKED',
                    message: 'the automatic link was removed explicitly; the created Session exists but retry will not recreate the link or send the prompt',
                };
            }
        });
        this.observedLinks.delete(operationId);
        return this.reportFor(this.repo().snapshot().operations[operationId]);
    }
    async completeRemoteLinkAndPrompt(operationId, input, signal) {
        let record = this.repo().snapshot().operations[operationId];
        const target = record.target;
        const host = record.host;
        if (target === undefined || host === null)
            return this.reportFor(record);
        if (record.link.status !== 'succeeded' && record.link.status !== 'rejected') {
            const rememberedLinkIds = [record.linkId, this.observedLinks.get(operationId)]
                .filter((value) => value !== undefined);
            if (this.linkRevocationObserved(record, rememberedLinkIds))
                return this.settleRevokedLink(operationId);
            await this.updateOperation(operationId, (draft) => {
                draft.link = { status: 'pending' };
            });
            // An explicit removal may have completed while the pending marker was
            // being persisted. Re-check immediately before the network side effect.
            if (this.linkRevocationObserved(record, rememberedLinkIds))
                return this.settleRevokedLink(operationId);
            try {
                const linked = await this.managed.connect({
                    senderSessionId: record.requesterSessionId,
                    host,
                    targetSession: target.sessionId,
                    allowResume: true,
                    signal,
                });
                const observedIds = [linked.link_id, ...rememberedLinkIds];
                // A managed reconnect may legitimately replace an old link id with a
                // fresh one. Only an explicit removal (or disappearance of the new
                // link itself) revokes this retry; automatic replacement is not removal.
                if (this.linkExplicitlyRemoved(observedIds)
                    || !this.managed.hasLocalLink(linked.link_id, record.requesterSessionId)) {
                    // The retry may have registered a replacement link while the old
                    // one was being revoked. Remove that accidental replacement before
                    // settling; never deliver the reserved prompt through it.
                    await this.removeRetiredLink(record, linked.link_id);
                    return this.settleRevokedLink(operationId);
                }
                this.observedLinks.set(operationId, linked.link_id);
                await this.updateOperation(operationId, (draft) => {
                    draft.link = { status: 'succeeded', link_id: linked.link_id };
                    draft.linkId = linked.link_id;
                });
                this.observedLinks.delete(operationId);
            }
            catch (error) {
                const code = isFailure(error) ? error.code : 'LINK_UNAVAILABLE';
                const message = error instanceof Error ? error.message : 'the new Session could not be linked automatically';
                // The manager registers both endpoints before starting the tunnel, so
                // TUNNEL_FAILED and similar post-commit failures can still leave a
                // durable link. Remember its id immediately so a later explicit
                // removal is not mistaken for an unattempted link on retry.
                const registeredLinkId = this.managed.localLinkId(record.requesterSessionId, target.sessionId, target.nodeId)
                    ?? this.observedLinks.get(operationId);
                if (registeredLinkId !== undefined)
                    this.observedLinks.set(operationId, registeredLinkId);
                const removed = this.linkExplicitlyRemoved([
                    ...rememberedLinkIds,
                    ...(registeredLinkId === undefined ? [] : [registeredLinkId]),
                ]);
                const rememberedDisappeared = rememberedLinkIds.length > 0
                    && !rememberedLinkIds.some(linkId => this.managed.hasLocalLink(linkId, record.requesterSessionId));
                // With a registered replacement, a missing old id alone is automatic
                // replacement. Without one, a missing old id is still revocation.
                if (removed) {
                    // Even the same id can be registered again by an in-flight connect
                    // after the explicit removal won the local race. Remove whichever
                    // registration is still visible before settling the operation.
                    if (registeredLinkId !== undefined
                        && this.managed.hasLocalLink(registeredLinkId, record.requesterSessionId)) {
                        await this.removeRetiredLink(record, registeredLinkId);
                    }
                    return this.settleRevokedLink(operationId);
                }
                if (registeredLinkId === undefined && rememberedDisappeared) {
                    return this.settleRevokedLink(operationId);
                }
                await this.updateOperation(operationId, (draft) => {
                    draft.link = stageError(code, message, 'unknown');
                    if (registeredLinkId !== undefined)
                        draft.linkId = registeredLinkId;
                });
                if (registeredLinkId !== undefined)
                    this.observedLinks.delete(operationId);
                return this.reportFor(this.repo().snapshot().operations[operationId]);
            }
            record = this.repo().snapshot().operations[operationId];
        }
        if (record.link.status !== 'succeeded' || record.linkId === undefined)
            return this.reportFor(record);
        if (!record.promptRequested)
            return this.reportFor(record);
        if (record.prompt.status === 'accepted' || record.prompt.status === 'rejected')
            return this.reportFor(record);
        let activeLinkId = record.linkId;
        const explicitlyRemoved = this.linkExplicitlyRemoved(activeLinkId);
        if (!explicitlyRemoved && !this.managed.hasLocalLink(activeLinkId, record.requesterSessionId)) {
            // A managed reconnect may replace a confirmed automatic link with a new
            // id for the same endpoints without any explicit revocation. An untouched
            // prompt can safely follow that replacement. Once delivery was attempted,
            // switching ids could defeat per-link deduplication and send it twice.
            const replacementLinkId = this.managed.localLinkId(record.requesterSessionId, target.sessionId, target.nodeId);
            const rememberedReplacement = this.observedLinks.get(operationId);
            // The manager may have replaced the confirmed id before this operation
            // observed it. Its lineage on an explicit removal attributes the removal
            // to the replacement even when no control write recorded that id yet.
            if (rememberedReplacement !== undefined && rememberedReplacement !== activeLinkId
                && this.linkExplicitlyRemoved(rememberedReplacement)) {
                return this.settleConfirmedReplacementRevoked(operationId, rememberedReplacement);
            }
            if (replacementLinkId !== undefined && replacementLinkId !== activeLinkId) {
                this.observedLinks.set(operationId, replacementLinkId);
                if (record.prompt.status === 'not_run') {
                    if (input.prompt === undefined)
                        return this.reportFor(record);
                    await this.updateOperation(operationId, (draft) => {
                        draft.link = { status: 'succeeded', link_id: replacementLinkId };
                        draft.linkId = replacementLinkId;
                    });
                    this.observedLinks.delete(operationId);
                    record = this.repo().snapshot().operations[operationId];
                    activeLinkId = replacementLinkId;
                }
                else {
                    await this.updateOperation(operationId, (draft) => {
                        const messageId = draft.prompt.message_id ?? draft.promptMessageId;
                        draft.prompt = {
                            status: 'unknown',
                            code: 'LINK_REPLACED',
                            message: 'the confirmed automatic link was replaced after prompt delivery was attempted; the prior delivery outcome is unconfirmed and the reserved prompt will not be sent over a different link id',
                            ...(messageId === undefined ? {} : { message_id: messageId }),
                        };
                    });
                    return this.reportFor(this.repo().snapshot().operations[operationId]);
                }
            }
        }
        if (explicitlyRemoved || !this.managed.hasLocalLink(activeLinkId, record.requesterSessionId)) {
            await this.updateOperation(operationId, (draft) => {
                if (draft.prompt.status === 'pending' || draft.prompt.status === 'unknown') {
                    const messageId = draft.prompt.message_id ?? draft.promptMessageId;
                    draft.prompt = {
                        status: 'unknown',
                        code: 'LINK_REVOKED',
                        message: 'the automatic link was removed explicitly after prompt delivery was attempted; delivery remains unconfirmed and retry will not recreate the link or resend the prompt',
                        ...(messageId === undefined ? {} : { message_id: messageId }),
                    };
                }
                else {
                    // No prompt attempt was admitted, so the pre-send cancellation is a
                    // definite rejection rather than an uncertain delivery outcome.
                    draft.prompt = {
                        status: 'rejected',
                        code: 'LINK_REVOKED',
                        message: 'the automatic link was removed explicitly; the created Session exists but retry will not recreate the link or send the prompt',
                    };
                }
            });
            return this.reportFor(this.repo().snapshot().operations[operationId]);
        }
        if (record.prompt.status === 'not_run') {
            if (input.prompt === undefined)
                return this.reportFor(record);
            const promptMessageId = record.promptMessageId ?? randomUUID();
            await this.updateOperation(operationId, (draft) => {
                draft.prompt = { status: 'pending' };
                draft.promptMessageId = promptMessageId;
            });
            try {
                const sent = await this.managed.send({
                    linkId: activeLinkId,
                    senderSessionId: record.requesterSessionId,
                    message: input.prompt,
                    messageId: promptMessageId,
                    signal,
                });
                await this.applyRemotePromptResult(operationId, sent.status, sent.error, promptMessageId);
            }
            catch (error) {
                if (isFailure(error) && ['MESSAGE_EMPTY', 'INVALID_CONTENT', 'MESSAGE_TOO_LARGE', 'NOT_AUTHORIZED_SENDER'].includes(error.code)) {
                    await this.updateOperation(operationId, (draft) => {
                        draft.prompt = stageError(error.code, error.message, 'rejected');
                    });
                }
                else {
                    await this.updateOperation(operationId, (draft) => {
                        draft.prompt = stageError(isFailure(error) ? error.code : 'OUTCOME_UNKNOWN', error instanceof Error ? error.message : 'prompt delivery outcome is unknown');
                    });
                }
            }
            return this.reportFor(this.repo().snapshot().operations[operationId]);
        }
        // A previous attempt was persisted as pending/unknown. Resolve the existing
        // reliable message record first; only an absent record falls back to send
        // under the same reserved message id.
        const promptMessageId = record.promptMessageId;
        if (promptMessageId === undefined) {
            await this.updateOperation(operationId, (draft) => {
                draft.prompt = stageError('OUTCOME_UNKNOWN', 'the prompt attempt has no recoverable message reference');
            });
            return this.reportFor(this.repo().snapshot().operations[operationId]);
        }
        try {
            let sent;
            try {
                sent = await this.managed.retry({
                    linkId: activeLinkId,
                    senderSessionId: record.requesterSessionId,
                    messageId: promptMessageId,
                    signal,
                });
            }
            catch (error) {
                if (!isFailure(error) || error.code !== 'NOT_RETRYABLE')
                    throw error;
                if (input.prompt === undefined)
                    return this.reportFor(record);
                sent = await this.managed.send({
                    linkId: activeLinkId,
                    senderSessionId: record.requesterSessionId,
                    message: input.prompt,
                    messageId: promptMessageId,
                    signal,
                });
            }
            await this.applyRemotePromptResult(operationId, sent.status, sent.error, promptMessageId);
        }
        catch (error) {
            await this.updateOperation(operationId, (draft) => {
                draft.prompt = stageError(isFailure(error) ? error.code : 'OUTCOME_UNKNOWN', error instanceof Error ? error.message : 'prompt delivery outcome is unknown');
            });
        }
        return this.reportFor(this.repo().snapshot().operations[operationId]);
    }
    async applyRemotePromptResult(operationId, status, error, messageId) {
        await this.updateOperation(operationId, (draft) => {
            if (status === 'accepted') {
                draft.prompt = { status: 'accepted', message_id: messageId };
            }
            else {
                const rejected = status === 'rejected';
                // Message acknowledgements permit failure codes up to 128 characters,
                // while durable control stages retain at most 64. Never copy an
                // out-of-contract peer code into control.json and make it unreadable.
                const code = typeof error?.code === 'string' && error.code.length > 0 && error.code.length <= 64
                    ? error.code
                    : rejected ? 'PROMPT_REJECTED' : 'PROMPT_OUTCOME_UNKNOWN';
                draft.prompt = {
                    status: rejected ? 'rejected' : 'unknown',
                    code,
                    message: sanitizeMessage(error?.message ?? (rejected
                        ? 'the target rejected the initial prompt'
                        : 'the initial prompt delivery outcome is unknown'), 300),
                    message_id: messageId,
                };
            }
        });
    }
    /**
     * Target-side dispatcher used by the existing authenticated loopback control
     * endpoint. It accepts only the three restricted Session actions.
     * @param request - action and bounded input payload.
     * @returns operation-specific structured result.
     */
    async handleControlRequest(request) {
        if (this.stopping)
            failure('NOT_RUNNING', 'Session control domain is stopping');
        if (request === null || typeof request !== 'object' || !isPlainObject(request.request)) {
            failure('INVALID_CONTROL_REQUEST', 'Session control request is invalid');
        }
        if (request.action === 'inspect') {
            const sessionId = request.request.sessionId;
            if (typeof sessionId !== 'string')
                failure('INVALID_CONTROL_REQUEST', 'inspect request is invalid');
            validateSessionId(sessionId);
            const snapshot = await this.inspect({ sessionId, signal: this.lifecycle.signal });
            return { ...snapshot, via: 'local' };
        }
        if (request.action === 'rename') {
            const { sessionId, title } = request.request;
            if (typeof sessionId !== 'string' || typeof title !== 'string')
                failure('INVALID_CONTROL_REQUEST', 'rename request is invalid');
            validateSessionId(sessionId);
            const result = await this.rename({ sessionId, title, signal: this.lifecycle.signal });
            return { ...result, via: 'local' };
        }
        if (request.action === 'create') {
            const payload = request.request;
            if (!isPlainObject(payload) || typeof payload.operationId !== 'string' || !OPERATION_ID.test(payload.operationId)
                || !isSafeIdentifier(payload.requesterNodeId) || !isSafeIdentifier(payload.requesterSessionId)
                || typeof payload.plannedSessionId !== 'string' || !isSafeIdentifier(payload.plannedSessionId)
                || typeof payload.fingerprint !== 'string' || !FINGERPRINT.test(payload.fingerprint)
                || (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.length > 32_768))) {
                failure('INVALID_CONTROL_REQUEST', 'Session control create request is invalid');
            }
            return this.handleTargetCreate(payload, this.lifecycle.signal);
        }
        failure('UNSUPPORTED_CONTROL_ACTION', 'control action is not supported');
    }
    async withTargetLock(key, work) {
        const previous = this.targetLocks.get(key) ?? Promise.resolve();
        const run = previous.then(work);
        const tail = run.then(() => { }, () => { });
        this.targetLocks.set(key, tail);
        try {
            return await run;
        }
        finally {
            if (this.targetLocks.get(key) === tail)
                this.targetLocks.delete(key);
        }
    }
    targetReport(record) {
        const create = record.createState === 'succeeded'
            ? { status: 'succeeded' }
            : record.createState === 'rejected'
                ? { status: 'rejected', ...(record.createCode === undefined ? {} : { code: record.createCode }), ...(record.createMessage === undefined ? {} : { message: record.createMessage }) }
                : { status: 'unknown', code: record.createCode ?? 'CREATE_OUTCOME_UNKNOWN', ...(record.createMessage === undefined ? {} : { message: record.createMessage }) };
        let title;
        if (!record.titleRequested)
            title = { status: 'not_requested' };
        else if (record.createState !== 'succeeded')
            title = { status: 'not_run' };
        else if (record.titleResult !== undefined)
            title = publicStage(record.titleResult);
        else if (record.titleState === 'succeeded' || record.titleState === 'rejected') {
            title = { status: record.titleState };
        }
        else {
            title = { status: 'unknown', code: 'OUTCOME_UNKNOWN', message: 'title outcome was not confirmed' };
        }
        return {
            node_id: this.nodeId(),
            ...(record.sessionId === undefined ? {} : { session_id: record.sessionId }),
            ...(record.sessionId === undefined ? {} : { cwd: record.cwd ?? null, agent_preset: record.agentPreset ?? null }),
            create,
            title,
        };
    }
    async handleTargetCreate(payload, signal) {
        if (!OPERATION_ID.test(payload.operationId) || !isSafeIdentifier(payload.requesterNodeId)
            || !isSafeIdentifier(payload.requesterSessionId) || !isSafeIdentifier(payload.plannedSessionId)
            || !FINGERPRINT.test(payload.fingerprint)) {
            failure('INVALID_CONTROL_REQUEST', 'Session control create request is invalid');
        }
        const key = creationKey(payload.requesterNodeId, payload.operationId);
        return this.withTargetLock(key, async () => {
            let existing = this.repo().snapshot().creations[key];
            // A persisted pending/unknown target operation may already have reached
            // native creation or title commit before its result was recorded. Keep
            // that uncertainty when a later retry presents a definite failure.
            const priorCreateUncertain = existing !== undefined
                && (existing.createState === 'pending' || existing.createState === 'unknown');
            const priorTitleUncertain = existing !== undefined && existing.titleRequested
                && existing.createState === 'succeeded'
                && (existing.titleState === 'pending' || existing.titleState === 'unknown');
            if (existing !== undefined) {
                if (existing.fingerprint !== payload.fingerprint || existing.requesterSessionId !== payload.requesterSessionId
                    || existing.plannedSessionId !== payload.plannedSessionId) {
                    failure('OPERATION_CONFLICT', 'this create operation was already used with different request fields');
                }
            }
            else {
                const timestamp = nowIso(this.now);
                const titleRequested = payload.title !== undefined;
                const fresh = {
                    requesterNodeId: payload.requesterNodeId,
                    requesterSessionId: payload.requesterSessionId,
                    operationId: payload.operationId,
                    fingerprint: payload.fingerprint,
                    plannedSessionId: payload.plannedSessionId,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                    createState: 'pending',
                    titleRequested,
                    titleState: titleRequested ? 'pending' : 'not_requested',
                };
                await this.repo().update((draft) => {
                    draft.creations[key] = fresh;
                });
                existing = fresh;
            }
            const update = async (mutate) => {
                await this.repo().update((draft) => {
                    const record = draft.creations[key];
                    if (record === undefined)
                        throw new Error('target creation record disappeared');
                    mutate(record);
                    record.updatedAt = nowIso(this.now);
                });
            };
            let record = this.repo().snapshot().creations[key];
            if ((record.createState === 'pending' || record.createState === 'unknown')
                && record.createCode !== 'CREATE_IDENTITY_MISMATCH') {
                // A pre-generated identity is the target-side idempotence key. If a
                // previous process died after native creation, this public passive
                // lookup finds that exact Session and adopts it without creating again.
                let info;
                try {
                    info = await this.adapter.targetInfo(record.plannedSessionId, signal);
                }
                catch (error) {
                    await update((draft) => {
                        draft.createState = 'unknown';
                        draft.createCode = isFailure(error) ? error.code : 'CREATE_OUTCOME_UNKNOWN';
                        draft.createMessage = sanitizeMessage(error instanceof Error ? error.message : 'target inspection failed', 300);
                    });
                    return this.targetReport(this.repo().snapshot().creations[key]);
                }
                if (info.exists) {
                    if (!info.ordinary || info.archived) {
                        await update((draft) => {
                            if (priorCreateUncertain) {
                                draft.createState = 'unknown';
                                draft.createCode = 'CREATE_OUTCOME_UNKNOWN';
                                draft.createMessage = info.archived
                                    ? 'a previous creation attempt was not confirmed; the planned Session identity is now archived, so the earlier attempt may have created it'
                                    : 'a previous creation attempt was not confirmed; the planned Session identity now belongs to subagent routing, so the earlier outcome is unresolved';
                            }
                            else {
                                draft.createState = 'rejected';
                                draft.createCode = info.archived ? 'TARGET_ARCHIVED' : 'TARGET_SUBAGENT';
                                draft.createMessage = 'the pre-generated Session identity belongs to an unavailable Session';
                            }
                        });
                        return this.targetReport(this.repo().snapshot().creations[key]);
                    }
                    await update((draft) => {
                        draft.createState = 'succeeded';
                        delete draft.createCode;
                        delete draft.createMessage;
                        draft.sessionId = draft.plannedSessionId;
                        draft.cwd = info.cwd;
                        draft.agentPreset = info.agentPreset;
                    });
                }
                else {
                    try {
                        const created = await this.adapter.createNamed(record.plannedSessionId, signal);
                        if (created.sessionId !== record.plannedSessionId) {
                            await update((draft) => {
                                draft.createState = 'unknown';
                                draft.createCode = 'CREATE_IDENTITY_MISMATCH';
                                draft.createMessage = 'native creation reported a different Session identity; it was not adopted or prompted';
                            });
                            return this.targetReport(this.repo().snapshot().creations[key]);
                        }
                        let after;
                        try {
                            after = await this.adapter.targetInfo(record.plannedSessionId, signal);
                        }
                        catch {
                            after = {
                                exists: true, ordinary: true, archived: false,
                                cwd: info.cwd, agentPreset: created.agentPreset ?? info.agentPreset,
                            };
                        }
                        await update((draft) => {
                            draft.createState = 'succeeded';
                            delete draft.createCode;
                            delete draft.createMessage;
                            draft.sessionId = created.sessionId;
                            draft.cwd = after.cwd;
                            draft.agentPreset = created.agentPreset ?? after.agentPreset;
                        });
                    }
                    catch (error) {
                        if (isFailure(error)) {
                            const rejected = ['CREATE_REJECTED', 'CREATE_PRESET_UNAVAILABLE', 'TARGET_SUBAGENT'].includes(error.code);
                            await update((draft) => {
                                draft.createState = rejected ? 'rejected' : 'unknown';
                                draft.createCode = error.code;
                                draft.createMessage = sanitizeMessage(error.message, 300);
                            });
                        }
                        else {
                            await update((draft) => {
                                draft.createState = 'unknown';
                                draft.createCode = 'CREATE_OUTCOME_UNKNOWN';
                                draft.createMessage = sanitizeMessage(error instanceof Error ? error.message : 'target creation failed', 300);
                            });
                        }
                    }
                }
            }
            record = this.repo().snapshot().creations[key];
            if (record.createState === 'succeeded' && record.titleRequested
                && record.titleState !== 'succeeded' && record.titleState !== 'rejected') {
                if (payload.title === undefined)
                    failure('INVALID_CONTROL_REQUEST', 'retry omitted the original title');
                try {
                    const accepted = await this.adapter.rename(record.plannedSessionId, payload.title, signal);
                    await update((draft) => {
                        draft.titleState = 'succeeded';
                        draft.titleResult = { status: 'succeeded', title: accepted.title, seq: accepted.seq };
                    });
                }
                catch (error) {
                    if (isFailure(error) && ['TITLE_INVALID', 'RENAME_UNAVAILABLE', 'TARGET_ARCHIVED', 'TARGET_SUBAGENT', 'TARGET_NOT_FOUND', 'TARGET_UNAVAILABLE'].includes(error.code)) {
                        await update((draft) => {
                            if (priorTitleUncertain) {
                                draft.titleState = 'unknown';
                                draft.titleResult = stageError('RENAME_OUTCOME_UNKNOWN', 'a previous rename attempt was not confirmed; the later retry did not change the title, but the earlier outcome remains unknown');
                            }
                            else {
                                draft.titleState = 'rejected';
                                draft.titleResult = stageError(error.code, error.message, 'rejected');
                            }
                        });
                    }
                    else {
                        await update((draft) => {
                            draft.titleState = 'unknown';
                            draft.titleResult = stageError(isFailure(error) && error.code === 'RENAME_OUTCOME_UNKNOWN' ? error.code : 'OUTCOME_UNKNOWN', error instanceof Error ? error.message : 'title outcome is unknown');
                        });
                    }
                }
            }
            return this.targetReport(this.repo().snapshot().creations[key]);
        });
    }
}
//# sourceMappingURL=service.js.map