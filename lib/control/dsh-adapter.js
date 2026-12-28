import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { renderInitialPromptHeader } from '../protocol/render.js';
import { CollaborationError } from '../runtime/errors.js';
import { sanitizeMessage } from '../shared/validation.js';
import { parseGoalSnapshot } from './schema.js';
function fail(code, message, cause) {
    throw new CollaborationError(message, code, cause === undefined ? undefined : { cause });
}
function errorCode(error) {
    if (typeof error !== 'object' || error === null || !('code' in error))
        return undefined;
    const code = error.code;
    return typeof code === 'string' ? code : undefined;
}
function errorText(error) {
    return error instanceof Error ? error.message : '';
}
function isSessionNotFound(error) {
    return errorCode(error) === 'SESSION_QUERY_SESSION_NOT_FOUND' || errorCode(error) === 'session/not-found';
}
async function untilAborted(operation, signal) {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers();
    const onAbort = () => {
        aborted.reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
        return await Promise.race([operation, aborted.promise]);
    }
    finally {
        signal.removeEventListener('abort', onAbort);
    }
}
function projectTitle(value) {
    if (typeof value === 'string' && value.trim().length > 0)
        return { availability: 'present', value };
    return value === null ? { availability: 'absent' } : { availability: 'unavailable' };
}
function projectTodos(value) {
    if (!Array.isArray(value)) {
        return value === null ? { availability: 'absent' } : { availability: 'unavailable' };
    }
    const maxItems = 100;
    const items = [];
    let truncated = value.length > maxItems;
    for (const entry of value.slice(0, maxItems)) {
        if (typeof entry !== 'object' || entry === null)
            return { availability: 'unavailable' };
        const item = entry;
        if (typeof item.content !== 'string'
            || (item.status !== 'pending' && item.status !== 'in_progress' && item.status !== 'completed')) {
            return { availability: 'unavailable' };
        }
        const content = sanitizeMessage(item.content, 501);
        if (content.length > 500) {
            truncated = true;
            items.push({ content: sanitizeMessage(item.content, 500), status: item.status });
        }
        else {
            items.push({ content, status: item.status });
        }
    }
    return {
        availability: 'present',
        items,
        ...(truncated ? { truncated: true } : {}),
    };
}
function projectGoal(value) {
    if (value === null)
        return { availability: 'absent' };
    if (typeof value !== 'object')
        return { availability: 'unavailable' };
    const raw = value;
    const goal = raw.goal;
    if (typeof goal !== 'object' || goal === null)
        return { availability: 'unavailable' };
    const snapshot = goal;
    if (typeof snapshot.objective !== 'string' || typeof snapshot.phase !== 'string') {
        return { availability: 'unavailable' };
    }
    let truncated = false;
    const limited = (text, max) => {
        const clean = sanitizeMessage(text, max + 1);
        if (clean.length > max) {
            truncated = true;
            return clean.slice(0, max);
        }
        return clean;
    };
    const result = {
        objective: limited(snapshot.objective, 2000),
        phase: snapshot.phase,
    };
    if (typeof snapshot.id === 'string')
        result.id = snapshot.id;
    if (typeof snapshot.revision === 'number' && Number.isSafeInteger(snapshot.revision))
        result.revision = snapshot.revision;
    if (typeof snapshot.maxGoalRounds === 'number' && Number.isSafeInteger(snapshot.maxGoalRounds)) {
        result.max_goal_rounds = snapshot.maxGoalRounds;
    }
    if (typeof raw.roundsStarted === 'number' && Number.isSafeInteger(raw.roundsStarted)) {
        result.rounds_started = raw.roundsStarted;
    }
    const blocked = snapshot.blockedReason;
    if (typeof blocked === 'object' && blocked !== null) {
        const reason = blocked;
        if (typeof reason.code === 'string')
            result.blocked_code = reason.code;
        if (typeof reason.message === 'string')
            result.blocked_message = limited(reason.message, 500);
    }
    const validated = parseGoalSnapshot(result);
    if (validated === undefined)
        return { availability: 'unavailable' };
    return { availability: 'present', value: validated, ...(truncated ? { truncated: true } : {}) };
}
function messageWithMarker(value, header, senderSessionId) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    const message = value;
    if (message.role !== 'user' || message.source?.kind !== 'agent-message'
        || message.source.senderSessionId !== senderSessionId || typeof message.id !== 'string'
        || !Array.isArray(message.content))
        return undefined;
    const first = message.content[0];
    if (first?.type !== 'text' || first.text !== header)
        return undefined;
    return message.id;
}
/**
 * DSH Host adapter shared by local operations and the target side of SSH
 * control requests. Inspection never resolves an Agent; rename and prompt use
 * the native public paths that own their documented activation semantics.
 */
export class DshSessionControlAdapter {
    ctx;
    now;
    /**
     * @param ctx - Host context carrying Session, Session query, controller, and workspace services.
     * @param now - clock used for observation timestamps.
     */
    constructor(ctx, now = () => new Date()) {
        this.ctx = ctx;
        this.now = now;
    }
    isArchived(id) {
        return this.ctx.workspaceRegistry.archivedSessionIds.includes(id);
    }
    mapTargetFailure(error, signal, operation) {
        if (signal.aborted)
            fail('PLUGIN_STOPPING', `${operation} was cancelled`, error);
        const code = errorCode(error);
        if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
            fail('TARGET_NOT_FOUND', 'target Session does not exist', error);
        }
        if (code === 'session/agent-busy')
            fail('TARGET_SUBAGENT', 'target Session belongs to subagent routing', error);
        if (code === 'session/writer-held')
            fail('TARGET_UNAVAILABLE', 'target Session is owned by another process', error);
        fail('TARGET_UNAVAILABLE', `target Session could not be inspected for ${operation}`, error);
    }
    /**
     * Read passively whether a Session exists and what its header records.
     * @param sessionId - ordinary Session candidate.
     * @returns metadata without activating the Session.
     */
    async targetInfo(sessionId, signal) {
        const id = sessionId;
        let observation;
        try {
            observation = await this.ctx.sessionQuery.observeSession(id, { projectionMode: 'none', signal });
        }
        catch (error) {
            if (isSessionNotFound(error)) {
                return { exists: false, ordinary: false, archived: false, cwd: null, agentPreset: null };
            }
            if (signal.aborted)
                fail('PLUGIN_STOPPING', 'target inspection was cancelled', error);
            fail('TARGET_UNAVAILABLE', 'target Session metadata could not be read', error);
        }
        try {
            const header = observation.header;
            return {
                exists: true,
                ordinary: header.origin !== 'subagent',
                archived: this.isArchived(id),
                cwd: typeof header.cwd === 'string' ? header.cwd : null,
                agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : null,
            };
        }
        finally {
            observation[Symbol.dispose]();
        }
    }
    requireOrdinary(info) {
        if (!info.exists)
            fail('TARGET_NOT_FOUND', 'target Session does not exist');
        if (!info.ordinary)
            fail('TARGET_SUBAGENT', 'target Session belongs to subagent routing');
        if (info.archived)
            fail('TARGET_ARCHIVED', 'target Session is archived');
    }
    /**
     * Read one passive Session snapshot, using only non-activating Host APIs.
     * @param sessionId - target ordinary Session identity.
     * @param signal - read cancellation.
     * @returns target-local fields of the snapshot.
     */
    async inspect(sessionId, signal) {
        if (signal.aborted)
            fail('PLUGIN_STOPPING', 'Session inspection was cancelled');
        const id = sessionId;
        let info;
        try {
            info = await this.targetInfo(sessionId, signal);
        }
        catch (error) {
            if (error instanceof CollaborationError)
                throw error;
            this.mapTargetFailure(error, signal, 'inspection');
        }
        this.requireOrdinary(info);
        let state;
        try {
            state = await this.ctx.sessionController.state({ sessionId: id }, signal);
        }
        catch (error) {
            this.mapTargetFailure(error, signal, 'inspection');
        }
        let projections;
        try {
            projections = await this.ctx.sessionController.projections({ sessionId: id }, signal);
        }
        catch (error) {
            this.mapTargetFailure(error, signal, 'projection read');
        }
        if (projections === null)
            fail('TARGET_NOT_FOUND', 'target Session does not exist');
        if (signal.aborted)
            fail('PLUGIN_STOPPING', 'Session inspection was cancelled');
        let projectionsStatus;
        let title = { availability: 'unavailable' };
        let todos = { availability: 'unavailable' };
        let goal = { availability: 'unavailable' };
        let agentPreset = info.agentPreset;
        let cwd = info.cwd;
        if (projections.kind === 'sequenced') {
            projectionsStatus = { availability: 'sequenced', as_of_seq: projections.asOfSeq };
            const values = projections.values;
            title = projectTitle(values.title);
            todos = projectTodos(values.todos);
            goal = projectGoal(values.goal);
            if (typeof values.agentPreset === 'string')
                agentPreset = values.agentPreset;
            // The immutable header records the original project. DSH's effective
            // directory projection follows workspace-root changes and is preferred.
            if (typeof values.workingDirectory === 'string')
                cwd = values.workingDirectory;
        }
        else {
            projectionsStatus = { availability: 'migration_required' };
        }
        const queue = state.queue === null
            ? { readable: false, queued: null, steering: null, context: null, total: null }
            : state.queue.reduce((counts, item) => {
                if (item.placement === 'queued')
                    counts.queued += 1;
                else if (item.placement === 'steering')
                    counts.steering += 1;
                else
                    counts.context += 1;
                counts.total += 1;
                return counts;
            }, { readable: true, queued: 0, steering: 0, context: 0, total: 0 });
        const pendingInput = [...new Set(state.pendingInput)].filter((kind) => kind === 'approval' || kind === 'question' || kind === 'other');
        const loaded = state.active;
        return {
            session_id: sessionId,
            observed_at: this.now().toISOString(),
            cursor: state.cursor,
            loaded,
            activity: loaded ? (state.running ? 'running' : 'loaded_idle') : 'unloaded',
            running: state.running,
            pending_input: pendingInput,
            queue,
            cwd,
            agent_preset: agentPreset,
            projections: projectionsStatus,
            title,
            todos,
            goal,
            meaning: 'Point-in-time observation only. running=false does not mean the Session finished, succeeded, or failed.',
        };
    }
    /**
     * Rename an ordinary Session through the native controller, preserving its
     * normalization and explicit-title pinning.
     * @param sessionId - ordinary unarchived Session id.
     * @param title - raw requested title.
     * @param signal - caller cancellation before native admission.
     * @returns actual normalized title and committed sequence.
     */
    async rename(sessionId, title, signal) {
        if (signal.aborted)
            fail('PLUGIN_STOPPING', 'Session rename was cancelled');
        if (typeof title !== 'string' || title.trim().length === 0) {
            fail('TITLE_INVALID', 'title must contain visible characters');
        }
        const info = await this.targetInfo(sessionId, signal);
        this.requireOrdinary(info);
        if (signal.aborted)
            fail('PLUGIN_STOPPING', 'Session rename was cancelled before native admission');
        try {
            const accepted = await this.ctx.sessionController.rename({ sessionId: sessionId, title });
            if (typeof accepted.title !== 'string' || accepted.title.trim().length === 0
                || typeof accepted.seq !== 'number' || !Number.isSafeInteger(accepted.seq) || accepted.seq < 0) {
                fail('RENAME_OUTCOME_UNKNOWN', 'native rename returned an unexpected result');
            }
            return { title: accepted.title, seq: accepted.seq };
        }
        catch (error) {
            if (error instanceof CollaborationError)
                throw error;
            const code = errorCode(error);
            if (code === 'session/title-invalid') {
                fail('TITLE_INVALID', 'title contains no visible characters after native normalization', error);
            }
            if (code === 'session/agent-busy')
                fail('TARGET_SUBAGENT', 'target Session belongs to subagent routing', error);
            if (code === 'session/not-found')
                fail('TARGET_NOT_FOUND', 'target Session does not exist', error);
            if (code === 'session/writer-held')
                fail('TARGET_UNAVAILABLE', 'target Session is owned by another process', error);
            if (code === 'gateway/internal' && /^resume failed for session\b/.test(errorText(error))) {
                fail('TARGET_UNAVAILABLE', 'target Session could not be resumed before renaming', error);
            }
            if (code === 'gateway/internal' && /session-title|renaming is unavailable|not live/i.test(errorText(error))) {
                fail('RENAME_UNAVAILABLE', 'native Session title service is unavailable', error);
            }
            // The native call is not cancellable and receives no signal. Once it has
            // been invoked, a generic failure may follow a partial or unobserved
            // commit even when the caller aborted while waiting. Only the explicitly
            // classified native failures above prove that the title was not changed.
            fail('RENAME_OUTCOME_UNKNOWN', 'target Session rename outcome is unknown', error);
        }
    }
    /**
     * Create one new top-level ordinary Session under a pre-generated identity.
     * @param sessionId - plugin-generated target Session identity.
     * @param signal - cancellation checked only before admission.
     * @returns identity actually reported by the target Host.
     */
    async createNamed(sessionId, signal) {
        if (signal.aborted)
            fail('PLUGIN_STOPPING', 'Session creation was cancelled before admission');
        try {
            const created = await this.ctx.sessionController.create({ sessionId: sessionId });
            return {
                sessionId: created.sessionId,
                agentPreset: typeof created.agentPreset === 'string' ? created.agentPreset : null,
            };
        }
        catch (error) {
            const code = errorCode(error);
            if (code === 'agent-preset/no-default')
                fail('CREATE_PRESET_UNAVAILABLE', 'no default Agent preset is configured on the target Host', error);
            if (code === 'agent-preset/not-found')
                fail('CREATE_PRESET_UNAVAILABLE', 'requested default Agent preset is unavailable', error);
            if (code === 'agent-preset/invalid' || code === 'agent-preset/conflict')
                fail('CREATE_REJECTED', 'target Host rejected the requested Agent preset', error);
            if (code === 'session/agent-busy')
                fail('TARGET_SUBAGENT', 'target Session identity belongs to subagent routing', error);
            if (code === 'session/conflict')
                fail('CREATE_REJECTED', 'target Session identity conflicts with another directory', error);
            if (code === 'gateway/bad-request')
                fail('CREATE_REJECTED', 'target Host rejected the create request', error);
            // Native creation receives no cancellation signal; the signal checks at
            // admission cannot relabel a later generic native failure as a definite
            // pre-execution cancellation.
            fail('CREATE_OUTCOME_UNKNOWN', 'target Session creation outcome is unknown', error);
        }
    }
    /**
     * Inject a trusted Agent-authored initial prompt into a fresh ordinary Session.
     * @param input - real creator identity, operation id, prompt text, and cancellation.
     * @returns accepted native message id.
     */
    async injectInitialPrompt(input) {
        const info = await this.targetInfo(input.targetSessionId, input.signal);
        this.requireOrdinary(info);
        if (input.signal.aborted)
            fail('PLUGIN_STOPPING', 'initial prompt was cancelled before target activation');
        let found;
        try {
            found = await untilAborted(this.ctx.sessionController.resolveAgent(input.targetSessionId), input.signal);
        }
        catch (error) {
            if (input.signal.aborted)
                fail('PLUGIN_STOPPING', 'initial prompt was cancelled during target activation', error);
            this.mapTargetFailure(error, input.signal, 'initial prompt');
        }
        if (input.signal.aborted)
            fail('PLUGIN_STOPPING', 'initial prompt was cancelled before inbox insertion');
        if ('error' in found)
            this.mapTargetFailure(found.error, input.signal, 'initial prompt');
        const agent = found.agent;
        if (agent.session.header.origin === 'subagent')
            fail('TARGET_SUBAGENT', 'target Session belongs to subagent routing');
        if (this.isArchived(agent.id))
            fail('TARGET_ARCHIVED', 'target Session is archived');
        const header = renderInitialPromptHeader({
            operationId: input.operationId,
            senderNodeId: input.senderNodeId,
            senderSessionId: input.senderSessionId,
        });
        const message = createUserMessage({
            content: [
                { type: 'text', text: header },
                { type: 'text', text: input.prompt },
            ],
            source: {
                kind: 'agent-message',
                form: 'relay',
                senderSessionId: input.senderSessionId,
            },
        });
        try {
            agent.steer(message);
        }
        catch (error) {
            fail('PROMPT_OUTCOME_UNKNOWN', 'target inbox outcome is unknown', error);
        }
        return { messageId: message.id };
    }
    /**
     * Passively look for the plugin-generated marker of an interrupted local
     * injection. Finding it proves acceptance without resending the prompt.
     * @param input - original creator identity, operation id, target, and cancellation.
     * @returns the accepted native message id when present.
     */
    async findInitialPromptReceipt(input) {
        if (input.signal.aborted)
            fail('PLUGIN_STOPPING', 'initial prompt verification was cancelled');
        const header = renderInitialPromptHeader({
            operationId: input.operationId,
            senderNodeId: input.senderNodeId,
            senderSessionId: input.senderSessionId,
        });
        const live = this.ctx.agents.get(input.targetSessionId);
        if (live !== undefined) {
            for (const message of [...live.inbox.nextTurn, ...live.inbox.nextStep]) {
                const match = messageWithMarker(message, header, input.senderSessionId);
                if (match !== undefined)
                    return match;
            }
        }
        let observation;
        try {
            observation = await this.ctx.sessionQuery.observeSession(input.targetSessionId, {
                projectionMode: 'none',
                signal: input.signal,
            });
        }
        catch (error) {
            if (isSessionNotFound(error))
                return undefined;
            if (input.signal.aborted)
                fail('PLUGIN_STOPPING', 'initial prompt verification was cancelled', error);
            fail('TARGET_UNAVAILABLE', 'target Session could not be inspected for an initial prompt receipt', error);
        }
        try {
            try {
                // Read only the explicit event payloads needed for receipt recovery;
                // the observation's synchronous events array is deprecated for new code.
                const events = await observation.data.readEvents();
                if (input.signal.aborted)
                    fail('PLUGIN_STOPPING', 'initial prompt verification was cancelled');
                for (const raw of events) {
                    const event = raw;
                    if (event.type === 'user/message') {
                        const match = messageWithMarker(event.data, header, input.senderSessionId);
                        if (match !== undefined)
                            return match;
                    }
                    else if (event.type === 'agent/inbox/spliced') {
                        const inserted = event.data?.inserted;
                        if (!Array.isArray(inserted))
                            continue;
                        for (const value of inserted) {
                            const match = messageWithMarker(value, header, input.senderSessionId);
                            if (match !== undefined)
                                return match;
                        }
                    }
                }
                return undefined;
            }
            catch (error) {
                if (error instanceof CollaborationError)
                    throw error;
                if (input.signal.aborted)
                    fail('PLUGIN_STOPPING', 'initial prompt verification was cancelled', error);
                fail('TARGET_UNAVAILABLE', 'target Session log could not be read for an initial prompt receipt', error);
            }
        }
        finally {
            observation[Symbol.dispose]();
        }
    }
}
//# sourceMappingURL=dsh-adapter.js.map