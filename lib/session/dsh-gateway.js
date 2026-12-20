import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { renderEnvelopeHeader } from '../protocol/render.js';
function rejected(code, message) {
    return { status: 'rejected', code, message };
}
function isSessionNotFound(error) {
    return typeof error === 'object'
        && error !== null
        && 'code' in error
        && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND';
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
/**
 * DSH Host adapter that inspects ordinary Sessions without activating them and
 * installs accepted remote text through the native Session controller inbox path.
 */
export class DshSessionGateway {
    ctx;
    /** @param ctx - Host context carrying Agent, Session controller, query, and workspace services. */
    constructor(ctx) {
        this.ctx = ctx;
    }
    /** Deliver one authenticated collaboration envelope to its configured target. */
    async deliver(request) {
        const { envelope, allowResume, signal } = request;
        if (signal.aborted)
            return rejected('PLUGIN_STOPPING', 'delivery was cancelled before target inspection');
        const targetId = envelope.target.sessionId;
        const live = this.ctx.agents.get(targetId);
        if (live !== undefined) {
            return this.deliverToAgent(live, targetId, envelope, signal);
        }
        let observation;
        try {
            observation = await this.ctx.sessionQuery.observeSession(targetId, {
                projectionMode: 'none',
                signal,
            });
        }
        catch (error) {
            if (signal.aborted)
                return rejected('PLUGIN_STOPPING', 'delivery was cancelled during target inspection');
            if (isSessionNotFound(error))
                return rejected('TARGET_NOT_FOUND', 'target Session does not exist');
            return rejected('TARGET_UNAVAILABLE', 'target Session could not be inspected');
        }
        try {
            if (observation.header.origin === 'subagent') {
                return rejected('TARGET_SUBAGENT', 'target Session belongs to subagent routing');
            }
            if (this.isArchived(targetId)) {
                return rejected('TARGET_ARCHIVED', 'target Session is archived');
            }
            if (!allowResume) {
                return rejected('RESUME_NOT_ALLOWED', 'target Session is not loaded and resume is not authorized');
            }
        }
        finally {
            observation[Symbol.dispose]();
        }
        if (signal.aborted)
            return rejected('PLUGIN_STOPPING', 'delivery was cancelled before target activation');
        let found;
        try {
            found = await untilAborted(this.ctx.sessionController.resolveAgent(targetId), signal);
        }
        catch {
            if (signal.aborted)
                return rejected('PLUGIN_STOPPING', 'delivery was cancelled during target activation');
            return rejected('TARGET_UNAVAILABLE', 'target Session could not be activated');
        }
        if (signal.aborted)
            return rejected('PLUGIN_STOPPING', 'delivery was cancelled before target activation');
        if ('error' in found) {
            switch (found.error.code) {
                case 'session/not-found':
                    return rejected('TARGET_NOT_FOUND', 'target Session does not exist');
                case 'session/agent-busy':
                    return rejected('TARGET_SUBAGENT', 'target Session belongs to subagent routing');
                case 'session/writer-held':
                    return rejected('TARGET_WRITER_HELD', 'target Session is owned by another process');
                default:
                    return rejected('TARGET_UNAVAILABLE', 'target Session could not be activated');
            }
        }
        return this.deliverToAgent(found.agent, targetId, envelope, signal);
    }
    isArchived(id) {
        return this.ctx.workspaceRegistry.archivedSessionIds.includes(id);
    }
    deliverToAgent(agent, targetId, envelope, signal) {
        if (signal.aborted)
            return rejected('PLUGIN_STOPPING', 'delivery was cancelled before inbox insertion');
        if (agent.session.header.origin === 'subagent') {
            return rejected('TARGET_SUBAGENT', 'target Session belongs to subagent routing');
        }
        if (this.isArchived(targetId))
            return rejected('TARGET_ARCHIVED', 'target Session is archived');
        const message = createUserMessage({
            content: [
                { type: 'text', text: renderEnvelopeHeader(envelope) },
                { type: 'text', text: envelope.content },
            ],
            source: {
                kind: 'agent-message',
                form: 'relay',
                senderSessionId: envelope.sender.sessionId,
            },
        });
        try {
            agent.steer(message);
        }
        catch {
            return {
                status: 'unknown',
                code: 'DELIVERY_UNKNOWN',
                message: 'target inbox outcome is unknown',
            };
        }
        return { status: 'delivered', deliveredMessageId: message.id };
    }
}
//# sourceMappingURL=dsh-gateway.js.map