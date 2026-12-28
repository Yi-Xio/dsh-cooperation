import { ToolContextUnavailableError } from '@deepseek-ai/dsh-tools';
import { CollaborationError } from '../runtime/errors.js';
/**
 * Read the calling ordinary Agent Session id, rejecting agentless and subagent calls.
 * @param exec - tool execution context.
 * @returns calling Session id.
 */
export function requireCallerSession(exec) {
    const agent = exec.agent;
    if (agent === undefined) {
        throw new ToolContextUnavailableError('review collaboration tools require a calling agent');
    }
    if (agent.session.header.origin === 'subagent') {
        throw new CollaborationError('subagent Sessions cannot participate in configured review collaborations', 'NOT_AUTHORIZED_SENDER');
    }
    return agent.id;
}
/**
 * Surface a stable collaboration failure code in the text DSH shows the model.
 * The harness keeps `error.code` as result metadata but materializes only
 * `Error: <message>` for the model, so tool-boundary failures carry the code
 * in their visible message while preserving the original code and cause.
 * @param action - tool body whose collaboration failures should be visible.
 * @returns the tool body result on success.
 */
export async function withVisibleFailureCode(action) {
    try {
        return await action();
    }
    catch (error) {
        if (error instanceof CollaborationError) {
            throw new CollaborationError(`[${error.code}] ${error.message}`, error.code, { cause: error });
        }
        throw error;
    }
}
/** Serialize a send/retry result for model consumption without internal envelope fields. */
export function sendResultForModel(value) {
    return {
        status: value.status,
        link_id: value.linkId,
        message_id: value.messageId,
        ...(value.duplicate === undefined ? {} : { duplicate: value.duplicate }),
        ...(value.receipt === undefined ? {} : {
            receipt: {
                link_id: value.receipt.linkId,
                message_id: value.receipt.messageId,
                target_session_id: value.receipt.targetSessionId,
                delivered_message_id: value.receipt.deliveredMessageId,
            },
        }),
        ...(value.error === undefined ? {} : {
            error: {
                code: value.error.code,
                message: value.error.message,
            },
        }),
    };
}
function peerForModel(peer) {
    return {
        peer_id: peer.peerId,
        state: peer.state,
        connected: peer.connected,
        ...(peer.lastError === undefined ? {} : { last_error: peer.lastError }),
        ...(peer.since === undefined ? {} : { since: peer.since }),
    };
}
function countsForModel(counts) {
    return {
        outbox: { ...counts.outbox },
        inbox: { ...counts.inbox },
    };
}
function linkForModel(link) {
    return {
        id: link.id,
        local_node_id: link.localNodeId,
        local_session_id: link.localSessionId,
        remote_node_id: link.remoteNodeId,
        remote_session_id: link.remoteSessionId,
        allow_resume: link.allowResume,
        peer_connected: link.peerConnected,
        counts: countsForModel(link.counts),
    };
}
function issueForModel(issue) {
    return {
        direction: issue.direction,
        link_id: issue.linkId,
        message_id: issue.messageId,
        state: issue.state,
        updated_at: issue.updatedAt,
        retryable: issue.retryable,
        ...(issue.error === undefined ? {} : {
            error: {
                code: issue.error.code,
                message: issue.error.message,
            },
        }),
    };
}
/** Serialize runtime status as a bounded snake_case document. */
export function statusForModel(status) {
    return {
        node_id: status.nodeId,
        ...(status.listening === undefined ? {} : {
            listening: {
                host: status.listening.host,
                port: status.listening.port,
            },
        }),
        peers: status.peers.map(peerForModel),
        links: status.links.map(linkForModel),
        issues: status.issues.map(issueForModel),
    };
}
//# sourceMappingURL=shared.js.map